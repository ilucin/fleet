// Voice prompts: the composer records audio, this server sends it to a transcription service
// and answers with the text, which the UI appends to the prompt. OpenAI by default; ElevenLabs
// (Scribe) with web.voice.provider "elevenlabs" and its key, falling back to OpenAI when it
// fails. Keys come from the env var, else (macOS) the Keychain item of that name — never from
// the config file. No key → the feature is off (/api/settings says so, the mic is hidden).
// With kept takes (web.voice.keepTakes), the other service transcribes each take too, in the
// background, and its text goes into the take's .json (`alt`): a side-by-side from real use.
import fs from 'node:fs/promises';
import path from 'node:path';

import { HttpError } from './http.mjs';

export const KEY_NAME = 'OPENAI_SPEECH_TO_TEXT_API_KEY';
// Spoken replies: their own key when set (a restricted transcription key lacks the audio scope).
export const SPEECH_KEY_NAME = 'OPENAI_TEXT_TO_SPEECH_API_KEY';
export const DEFAULT_TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
const ENDPOINT = 'https://api.openai.com/v1/audio/transcriptions';
export const ELEVENLABS_KEY_NAME = 'ELEVENLABS_API_KEY';
export const DEFAULT_ELEVENLABS_MODEL = 'scribe_v2';
const ELEVENLABS_ENDPOINT = 'https://api.elevenlabs.io/v1/speech-to-text';
// Scribe takes words to expect (keyterms) instead of a prompt: letters, digits and spaces only.
const BASE_TERMS = ['Claude', 'fleet', 'tmux', 'commit', 'PR', 'branch', 'worktree'];
const MAX_TERMS = 50;
// OpenAI's limit for one file.
export const TRANSCRIBE_MAX_BYTES = 25 * 1024 * 1024;
const HINT_MAX = 400;
// A take of a second or more under this many bytes holds no audio: the recorder wrote only its
// header (the mic gave nothing). Opus at 48 kbit/s writes about 6 KB a second.
export const MIN_AUDIO_BYTES = 1024;
/** A recording kept after a failed transcription is deleted after this many days. */
export const KEEP_FAILED_DAYS = 30;
// A missing key is looked up again after this long (the user may add it to the Keychain).
const MISS_TTL_MS = 60 * 1000;

// Steers the model: Latin script for Croatian (it otherwise drifts to Cyrillic), and the
// vocabulary of a coding session. The UI adds the session's own words (name, repo).
const BASE_PROMPT = 'Glasovna poruka za AI coding agenta, hrvatski ili engleski, latinica. Pojmovi: Claude, fleet, tmux, commit, PR, branch.';
// Voice memos: a conversation between people, not a prompt.
export const MEMO_PROMPT = 'Razgovor kolega o poslu i idejama, hrvatski ili engleski, latinica.';

const EXT = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };

/** `audio/webm;codecs=opus` → `audio/webm`; null for anything that is not audio we know. */
/** File extension of an audioType. */
export const audioExt = (type) => EXT[type] ?? null;

export function audioType(contentType) {
  const base = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  return EXT[base] ? base : null;
}

/** The transcription prompt: the base vocabulary + the UI's hint (trimmed, one line, capped). */
export function buildPrompt(hint, base = BASE_PROMPT) {
  const extra = String(hint ?? '').replace(/\s+/g, ' ').trim().slice(0, HINT_MAX);
  return extra ? `${base} ${extra}` : base;
}

/**
 * Scribe's keyterms: the base vocabulary, the prompt's `Pojmovi: a, b.` list and the words of
 * `hint` (a session name, a repo: "api-public-specs, fleet" → api, public, specs, fleet), each
 * reduced to letters, digits and spaces, deduped (case-insensitive), capped.
 */
export function keyterms({ hint = '', prompt = '' } = {}) {
  const listed = (/Pojmovi:\s*([^.]*)/.exec(String(prompt))?.[1] ?? '').split(',');
  const hinted = String(hint).split(/[^\p{L}\p{N}]+/u);
  const out = new Map();
  for (const raw of [...BASE_TERMS, ...listed, ...hinted]) {
    const t = String(raw).replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (t.length >= 2 && !/^\d+$/.test(t) && !out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
  }
  return [...out.values()].slice(0, MAX_TERMS);
}

const flat = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Whether `text` came from the prompt, not from speech. On silence (a muted mic, an empty
 * recording) the model answers with the prompt itself, or with prose strung from its terms:
 * a transcript inside the prompt, one containing the prompt's opening, or one naming three or
 * more of its hyphenated terms (session names, which nobody reads out in a row).
 */
export function promptEcho(text, prompt) {
  const t = flat(text);
  const p = flat(prompt);
  if (!t || !p) return false;
  if (t.length >= 20 && p.includes(t)) return true;
  if (t.includes(p.slice(0, 30))) return true;
  const said = String(text).toLowerCase();
  const terms = new Set(String(prompt).toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+/gu) ?? []);
  let hits = 0;
  for (const term of terms) if (said.includes(term) && ++hits >= 3) return true;
  return false;
}

/**
 * Whether `text` is the end of `context` (the previous segment's transcript, sent as the prompt)
 * coming back: on a silent segment the model repeats the last words it was given. Two words or
 * more, so a short reply that happens to match is kept.
 */
export function contextEcho(text, context) {
  const t = flat(text);
  const c = flat(context);
  return !!t && !!c && t.split(' ').length >= 2 && c.endsWith(t);
}

// Faster than anyone speaks (Croatian or English run 2–4 words a second): text the model made
// up, typically a sentence strung from the prompt over a near-empty recording.
const MAX_WORDS_PER_SECOND = 6;

/**
 * Whether `text` is more words than `durationMs` of audio can hold (MAX_WORDS_PER_SECOND).
 * Unknown duration → false. A few words are always believable.
 */
export function tooFastForAudio(text, durationMs) {
  const ms = Number(durationMs);
  if (!Number.isFinite(ms) || ms <= 0) return false;
  const words = String(text ?? '').split(/\s+/).filter(Boolean).length;
  return words > 3 && words / Math.max(ms / 1000, 0.1) > MAX_WORDS_PER_SECOND;
}

/** The request body as a Buffer, refusing more than `limit` bytes. */
export function readAudio(req, limit = TRANSCRIBE_MAX_BYTES) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) return Promise.reject(tooLarge(limit));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        reject(tooLarge(limit));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(new HttpError(err.message, 400));
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

const tooLarge = (limit) => new HttpError(`recording too large (max ${Math.round(limit / 1024 / 1024)} MB)`, 413);

/**
 * The API key `name` (default KEY_NAME): the env var, else `security find-generic-password -s <name> -w` on macOS.
 * A hit is cached for good, a miss for a minute.
 */
export function createKeySource({ name = KEY_NAME, env = process.env, platform = process.platform, run, now = Date.now } = {}) {
  let key = null;
  let missedAt = -Infinity;
  return async function getKey() {
    if (key) return key;
    const fromEnv = env[name]?.trim();
    if (fromEnv) return (key = fromEnv);
    if (platform !== 'darwin' || !run || now() - missedAt < MISS_TTL_MS) return null;
    try {
      const { stdout } = await run('security', ['find-generic-password', '-s', name, '-w'], { timeout: 5000 });
      if (stdout.trim()) return (key = stdout.trim());
    } catch {
      /* not in the Keychain, or it is locked */
    }
    missedAt = now();
    return null;
  };
}

/**
 * @param {object} opts
 *   getKey    async () => key | null (createKeySource)
 *   model     OpenAI transcription model
 *   fetch     injectable for tests
 *   keepDir   a recording that fails to transcribe is saved here, so a long dictation is not lost;
 *             a saved one older than KEEP_FAILED_DAYS is deleted (at start and at each save)
 *   takesDir  with keepTakes > 0, every transcribed take (audio + a .json with its text) is saved
 *             here, the newest keepTakes kept: a corpus to compare transcription models on
 * @returns {{ enabled(), transcribe(req, hint, durationMs?): Promise<{ text, model }>, transcribeAudio(audio, type, prompt, durationMs?): Promise<{ text, model }> }}
 */
export function createTranscriber({ getKey, getElevenKey = async () => null, provider = 'openai', language = null, elevenModel = DEFAULT_ELEVENLABS_MODEL, keepDir = null, takesDir = null, keepTakes = 0, minBytes = MIN_AUDIO_BYTES, now = () => new Date(), model = DEFAULT_TRANSCRIBE_MODEL, maxBytes = TRANSCRIBE_MAX_BYTES, fetch = globalThis.fetch, timeoutMs = 120 * 1000, log = () => {} }) {
  async function enabled() {
    return Boolean((await getKey()) || (await elevenFirst()));
  }

  /** Whether ElevenLabs transcribes first: chosen in the config and its key is there. */
  async function elevenFirst() {
    return provider === 'elevenlabs' && Boolean(await getElevenKey());
  }

  /** `durationMs`: the recording's length as the UI measured it (optional; catches made-up text). */
  async function transcribe(req, hint, durationMs = null) {
    if (!(await enabled())) throw new HttpError(`voice input is off: no ${KEY_NAME} on this server`, 501);
    const type = audioType(req.headers?.['content-type']);
    if (!type) throw new HttpError('expected an audio body (webm, ogg, mp4, mp3 or wav)', 415);
    const audio = await readAudio(req, maxBytes);
    if (!audio.length) throw new HttpError('empty recording', 400);
    if (audio.length < minBytes && Number(durationMs) >= 1000) {
      log(`transcribe: refused ${audio.length} bytes for ${Math.round(Number(durationMs))} ms — the microphone gave no audio`);
      throw new HttpError('the recording holds no audio: the microphone gave nothing', 422);
    }
    try {
      const prompt = buildPrompt(hint);
      const terms = keyterms({ hint });
      const out = await transcribeAudio(audio, type, prompt, durationMs, terms);
      if (out.text) {
        const json = await keepTake(audio, type, { text: out.text, model: out.model, prompt, keyterms: terms, durationMs: Number(durationMs) || null });
        if (json) void compare(json, out.model, audio, type, prompt, durationMs, terms);
      }
      return out;
    } catch (err) {
      const kept = await keep(audio, type);
      if (kept) {
        log(`transcribe: kept the failed recording (${audio.length} bytes, ${type}) as ${kept}`);
        err.message += ' (the recording is kept on the server)';
      }
      throw err;
    }
  }

  /** Save a recording that failed; its path, or null. */
  async function keep(audio, type) {
    if (!keepDir) return null;
    const file = path.join(keepDir, `${now().toISOString().replace(/[:.]/g, '-')}.${EXT[type]}`);
    try {
      await fs.mkdir(keepDir, { recursive: true });
      await fs.writeFile(file, audio);
      await pruneFailed();
      return file;
    } catch (err) {
      log(`transcribe: could not keep the failed recording: ${err.message}`);
      return null;
    }
  }

  /** Delete failed recordings older than KEEP_FAILED_DAYS (by mtime). Best effort. */
  async function pruneFailed() {
    if (!keepDir) return;
    const cutoff = now().getTime() - KEEP_FAILED_DAYS * 24 * 3600 * 1000;
    let names;
    try {
      names = await fs.readdir(keepDir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(keepDir, name);
      try {
        const st = await fs.stat(file);
        if (st.isFile() && st.mtimeMs < cutoff) await fs.rm(file, { force: true });
      } catch {
        /* gone meanwhile */
      }
    }
  }
  void pruneFailed();

  /** Save a transcribed take for model comparisons (keepTakes), dropping the oldest beyond it; its .json path, or null. Best effort. */
  async function keepTake(audio, type, meta) {
    if (!takesDir || !(keepTakes > 0)) return null;
    const base = now().toISOString().replace(/[:.]/g, '-');
    try {
      await fs.mkdir(takesDir, { recursive: true });
      await fs.writeFile(path.join(takesDir, `${base}.${EXT[type]}`), audio);
      await fs.writeFile(path.join(takesDir, `${base}.json`), `${JSON.stringify({ ...meta, type, bytes: audio.length }, null, 2)}\n`);
      const stems = [...new Set((await fs.readdir(takesDir)).map((f) => f.replace(/\.[^.]+$/, '')))].sort();
      for (const stem of stems.slice(0, Math.max(0, stems.length - keepTakes))) {
        for (const f of await fs.readdir(takesDir)) if (f.startsWith(`${stem}.`)) await fs.rm(path.join(takesDir, f), { force: true });
      }
      return path.join(takesDir, `${base}.json`);
    } catch (err) {
      log(`transcribe: could not keep the take: ${err.message}`);
      return null;
    }
  }

  /** A kept take through the service that did not transcribe it; its text into the .json as `alt`. Best effort. */
  async function compare(json, usedModel, audio, type, prompt, durationMs, terms) {
    const other = usedModel === elevenModel ? 'openai' : 'elevenlabs';
    if (other === 'elevenlabs' && !(await getElevenKey())) return;
    if (other === 'openai' && !(await getKey())) return;
    const t0 = Date.now();
    let alt;
    try {
      const out = other === 'openai' ? await viaOpenAI(audio, type, prompt, durationMs) : await viaElevenLabs(audio, type, durationMs, terms);
      alt = { model: out.model, text: out.text, ms: Date.now() - t0 };
    } catch (err) {
      alt = { model: other === 'openai' ? model : elevenModel, error: err.message, ms: Date.now() - t0 };
    }
    try {
      const meta = JSON.parse(await fs.readFile(json, 'utf8'));
      await fs.writeFile(json, `${JSON.stringify({ ...meta, alt }, null, 2)}\n`);
    } catch {
      /* pruned meanwhile */
    }
  }

  /**
   * Audio bytes of a known `type` (audioType) → text. `prompt` steers OpenAI; `terms` (default:
   * from the prompt) are the words Scribe should expect. ElevenLabs first when configured, OpenAI
   * when it fails or is not set up.
   */
  async function transcribeAudio(audio, type, prompt = BASE_PROMPT, durationMs = null, terms = null) {
    if (await elevenFirst()) {
      try {
        return await viaElevenLabs(audio, type, durationMs, terms ?? keyterms({ prompt }));
      } catch (err) {
        if (!(await getKey())) throw err;
        log(`transcribe: ElevenLabs failed (${err.message}), falling back to OpenAI`);
      }
    }
    return viaOpenAI(audio, type, prompt, durationMs);
  }

  async function viaElevenLabs(audio, type, durationMs, terms) {
    const key = await getElevenKey();
    if (!key) throw new HttpError(`no ${ELEVENLABS_KEY_NAME} on this server`, 501);
    const form = new FormData();
    form.append('model_id', elevenModel);
    if (language) form.append('language_code', language);
    form.append('tag_audio_events', 'false');
    for (const t of terms ?? []) form.append('keyterms', t);
    form.append('file', new Blob([audio], { type }), `voice.${EXT[type]}`);
    let res;
    try {
      res = await fetch(ELEVENLABS_ENDPOINT, { method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      throw new HttpError(timedOut ? 'transcription timed out' : `transcription service unreachable: ${err?.message ?? err}`, timedOut ? 504 : 502);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.detail?.message || (typeof data?.detail === 'string' ? data.detail : '') || `HTTP ${res.status}`;
      log(`transcribe: ElevenLabs ${res.status}: ${msg}`);
      throw new HttpError(`transcription failed: ${msg}`, res.status === 429 ? 429 : 502);
    }
    return checked(String(data?.text ?? '').trim(), elevenModel, audio, type, durationMs, null);
  }

  async function viaOpenAI(audio, type, prompt, durationMs) {
    const key = await getKey();
    if (!key) throw new HttpError(`voice input is off: no ${KEY_NAME} on this server`, 501);
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('response_format', 'json');
    form.append('file', new Blob([audio], { type }), `voice.${EXT[type]}`);

    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      throw new HttpError(timedOut ? 'transcription timed out' : `transcription service unreachable: ${err?.message ?? err}`, timedOut ? 504 : 502);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      log(`transcribe: OpenAI ${res.status}: ${msg}`);
      // The key's problems are this server's, not the caller's: 502, never a 401 the UI would misread.
      throw new HttpError(`transcription failed: ${msg}`, res.status === 429 ? 429 : 502);
    }
    return checked(String(data?.text ?? '').trim(), model, audio, type, durationMs, prompt);
  }

  /** The text, or '' when it is made up (a prompt echo, more words than the audio holds); logged. */
  function checked(text, model, audio, type, durationMs, prompt) {
    const ms = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Math.round(Number(durationMs)) : null;
    const size = `${audio.length} bytes${ms ? `, ${ms} ms` : ''}, ${type}`;
    if (prompt && promptEcho(text, prompt)) {
      log(`transcribe: dropped a prompt echo (${text.length} chars from ${size}) — silent recording?`);
      return { text: '', model };
    }
    if (tooFastForAudio(text, ms)) {
      log(`transcribe: dropped made-up text (${text.length} chars from ${size}) — too many words for the audio`);
      return { text: '', model };
    }
    log(`transcribe: ${text.length} chars from ${size} (${model})`);
    return { text, model };
  }

  /** A line from the browser's recorder (POST /api/voice-log): the only trace of a take that never reached transcribe. */
  function note(event) {
    const line = voiceLogLine(event);
    if (line) log(`voice: ${line}`);
    return line;
  }

  return { enabled, transcribe, transcribeAudio, note };
}

/**
 * The recorder's event as one short log line ("stop label=Operator ms=8123 bytes=48211"), or null.
 * Only an event name and a few flat numbers / short words: never transcript text.
 */
export function voiceLogLine(event) {
  if (!event || typeof event !== 'object') return null;
  const name = String(event.event ?? '').replace(/[^\w-]/g, '').slice(0, 32);
  if (!name) return null;
  const parts = [name];
  for (const [k, v] of Object.entries(event).slice(0, 16)) {
    if (k === 'event' || !/^[a-zA-Z]\w{0,23}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) parts.push(`${k}=${Math.round(v * 1000) / 1000}`);
    else if (typeof v === 'boolean') parts.push(`${k}=${v}`);
    else if (typeof v === 'string' && v) parts.push(`${k}=${JSON.stringify(v.replace(/\s+/g, ' ').slice(0, 80))}`);
  }
  return parts.join(' ');
}

// Spoken replies (the voice operator): text → mp3 via OpenAI's speech endpoint, same key.
export const DEFAULT_SPEECH_MODEL = 'gpt-4o-mini-tts';
export const DEFAULT_VOICE = 'alloy';
const SPEECH_ENDPOINT = 'https://api.openai.com/v1/audio/speech';
// The endpoint takes at most 4096 characters.
export const SPEAK_MAX_CHARS = 4000;
const SPEECH_INSTRUCTIONS = 'Speak naturally and briskly, like a colleague giving a status update. Croatian text is Croatian (Latin script); keep English technical words in English.';

/**
 * Markdown as it should be read aloud: code blocks, tables, URLs and long ids dropped,
 * emphasis and link syntax unwrapped, list markers gone, whitespace collapsed.
 */
export function speechText(markdown) {
  let s = String(markdown ?? '');
  s = s.replace(/```[\s\S]*?(```|$)/g, ' ');
  s = s.replace(/^\s*\|.*\|\s*$/gm, ' ');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, ' ');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '');
  s = s.replace(/^\s*>\s?/gm, '');
  s = s.replace(/(\*\*|__|\*|_|~~)(\S(?:.*?\S)?)\1/g, '$2');
  s = s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  return s.length > SPEAK_MAX_CHARS ? `${s.slice(0, SPEAK_MAX_CHARS).replace(/\s+\S*$/, '')}…` : s;
}

/**
 * @param {object} opts
 *   getKey  async () => key | null (createKeySource)
 *   voice   OpenAI voice (config web.operator.voice)
 * @returns {{ enabled(): Promise<boolean>, voice: string, speak(text): Promise<Buffer> }}  mp3 bytes
 */
export function createSpeaker({ getKey, model = DEFAULT_SPEECH_MODEL, voice = DEFAULT_VOICE, fetch = globalThis.fetch, timeoutMs = 60 * 1000, log = () => {} }) {
  async function enabled() {
    return Boolean(await getKey());
  }

  async function speak(text) {
    const key = await getKey();
    if (!key) throw new HttpError(`spoken replies are off: no ${SPEECH_KEY_NAME} or ${KEY_NAME} on this server`, 501);
    const input = speechText(text);
    if (!input) throw new HttpError('nothing to say', 400);
    let res;
    try {
      res = await fetch(SPEECH_ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, voice, input, instructions: SPEECH_INSTRUCTIONS, response_format: 'mp3' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      throw new HttpError(timedOut ? 'speech timed out' : `speech service unreachable: ${err?.message ?? err}`, timedOut ? 504 : 502);
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      const msg = data?.error?.message || `HTTP ${res.status}`;
      log(`speak: OpenAI ${res.status}: ${msg}`);
      throw new HttpError(`speech failed: ${msg}`, res.status === 429 ? 429 : 502);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  return { enabled, voice, speak };
}
