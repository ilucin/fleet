// Live voice (plain/internal/features/live.plain): hands-free talk with a session. The browser
// streams the user's speech to OpenAI Realtime transcription (a short-lived token minted here) and
// posts each finished utterance, then the growing silence after it, to the turn route. Free rules
// (liveRule) decide whether a reply may be due; only then a warm talker — a headless Claude run by
// lib/agent-talk, its model from web.live.model — gets the new speech and the session's recent
// messages, and answers `.` (keep listening), words to speak, or words plus a `TASK:` line, which
// goes to the session's prompt queue. The reply streams back as sentences, so the browser can start
// reading the first while the rest is written. Every step's time is logged.
//
// Everything runs on the web server the browser talks to; the session may be on any host, reached
// through this server's own API (setHostApi), like meetings.
import fs from 'node:fs';
import path from 'node:path';

import { createTalk as createAgentTalk } from './agent-talk/index.mjs';
import { HttpError } from './http.mjs';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_EFFORT = 'low';
export const TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
/** The marks of silence (ms after the last word) at which the browser asks the turn route again. */
export const PAUSE_MARKS_MS = [800, 1200, 2500];
/** What a task the talker hands over starts with in the session's queue. */
export const TASK_PREFIX = '[live] ';
const CLIENT_SECRETS_URL = 'https://api.openai.com/v1/realtime/client_secrets';
const IDLE_CLOSE_MS = 10 * 60 * 1000;
const SESSION_FRESH_MS = 2000;
const TAIL_MESSAGES = 8;
const TAIL_CHARS = 400;
const TEXT_MAX = 4000;
const TASK_MAX = 4000;

// --- the rules: is a reply possibly due? ------------------------------------------------------

const Q_START = /^(šta|što|sta|kaj|kako|zašto|zasto|jel|je li|da li|koliko|koji|koja|koje|gdje|di|kad|kada|možeš|mozes|možemo|imaš|jesi|ima li|what|why|how|can|could|do you|did you|should|is it|are you)\b/i;
const ASK = /(šta misliš|što misliš|kaj misliš|šta ti misliš|kako ti se čini|što ti se čini|šta se tebi čini|what do you think|ima li smisla|jel ima smisla|reci mi|objasni|izdiktiraj|tell me|explain)/i;
const ADDRESS = /\b(fleet|fleete|claude|klod)\b/i;
const DO_START = /^(ajmo|ajde|napravi|mergaj|mergeaj|merge|pošalji|pokreni|pogledaj|provjeri|idemo|probaj|popravi|obriši|go ahead|do it|ok,? (ajmo|ajde|možeš|napravi)|možeš)\b/i;
const DO_ANY = /\b(ajmo|ajde|napravi|mergaj|mergeaj|mergeat|pošalji|pokreni|pogledaj|provjeri|probaj|popravi|obriši|prepričaj|izdiktiraj|možeš (to )?\w+)\b/i;

const lastSentence = (text) => (String(text).trim().split(/(?<=[.!?…])\s+/).pop() || '').trim();

/**
 * Whether the talker is asked now: the reason, or null. `text` is the last utterance, `silentMs`
 * how long the user has been silent since it, `sessionAsked` whether the session (or the talker)
 * asked a question the user has not answered yet; `force` is the user's "answer now".
 */
export function liveRule(text, silentMs, { sessionAsked = false, force = false } = {}) {
  if (force) return 'answer-now';
  const t = String(text ?? '').trim();
  if (!t) return null;
  const last = lastSentence(t);
  const question = /\?\s*$/.test(t) || Q_START.test(last) || ASK.test(t);
  if ((question || ADDRESS.test(t)) && silentMs >= 800) return 'question';
  if (sessionAsked && silentMs >= 1000) return 'answer';
  if ((DO_START.test(last) || DO_ANY.test(last)) && silentMs >= 1200) return 'instruction';
  if (silentMs >= 2500) return 'long-pause';
  return null;
}

/** The talker's instructions: the user's situation, and the three answers it may give. */
export const LIVE_BRIEF = `You are the voice of a Claude Code session in Fleet's Live mode. The user talks to you hands-free: their speech is transcribed continuously by machine speech-to-text (Croatian and English mixed, with mistakes) and reaches you in pieces. The last piece says how long they have been silent after it so far. Sometimes other people in the room speak too, and the transcript does not say who.

Most pieces need no reply. The user is in the middle of a thought, thinking aloud, explaining context, or talking to someone else. Talking over them is worse than answering a second late. But when they ask you something, hand you a task, or ask for your view and then pause, they are waiting for you, and silence there feels broken. A line saying they tapped "answer now" means: answer now, whatever came before.

When other people are in the conversation, you are a listener: speak only when someone names you (Fleet, Claude) or the user clearly turns to you ("what do you think", "šta misliš" after a pause). Questions people ask each other are not for you, even when you know the answer.

You are the fast front of the session. The main Claude Code session does the real work (code, PRs, research, background agents). Lines starting with [session …] show its status and its latest messages: that is what it has done and said, so answer from them when you are asked what happened. You run no tools yourself.

A task you hand over, or an approval you pass on, acts in the real world (merges, Slack posts). When the user's approval is conditional ("if I approve it, send it"), do not hand it over: ask first.

Answer every message in exactly one of these forms, and never describe what you are doing or thinking:
- \`.\` alone, to stay silent and keep listening.
- What you say aloud: one or two short spoken sentences in the user's language, plain text, no markdown.
- What you say aloud (a brief acknowledgement), then a last line \`TASK: <instruction for the main session>\` when the request needs work or facts you do not have.`;

/** A talker's whole answer → { say, task }: `.` says nothing; a `TASK:` line is the hand-over. */
export function parseReply(text) {
  const raw = String(text ?? '').trim();
  const m = /^\s*TASK:\s*([\s\S]+)$/m.exec(raw);
  const task = m ? m[1].trim().slice(0, TASK_MAX) : null;
  let say = (m ? raw.slice(0, m.index) : raw).trim();
  if (/^\.+$/.test(say)) say = '';
  return { say, task: task || null };
}

/**
 * Streamed text → the sentences finished so far and the rest. Stops at a `TASK:` line (never read
 * aloud), and a lone `.` is no sentence.
 */
export function takeSentences(buffer) {
  let text = String(buffer ?? '');
  const cut = text.search(/(^|\n)\s*TASK:/);
  const ended = cut >= 0;
  if (ended) text = text.slice(0, cut);
  const parts = text.split(/(?<=[.!?…])\s+/);
  const rest = ended ? '' : parts.pop();
  const done = parts.map((s) => s.trim()).filter((s) => s && !/^\.+$/.test(s));
  return { done, rest: rest ?? '', ended };
}

/** The session's last messages as the talker reads them: `User: …` / `Session: …` lines. */
export function tailText(messages, { count = TAIL_MESSAGES, chars = TAIL_CHARS } = {}) {
  const picked = (messages ?? []).filter((m) => (m?.kind === 'user' || m?.kind === 'assistant') && !m.queued && typeof m.text === 'string' && m.text.trim());
  return picked
    .slice(-count)
    .map((m) => {
      const t = m.text.replace(/\s+/g, ' ').trim();
      return `${m.kind === 'user' ? 'User' : 'Session'}: ${t.length > chars ? `${t.slice(0, chars)}…` : t}`;
    })
    .join('\n');
}

/** The session asked a question its last message ends with, after the talker's last turn. */
export function sessionAskedSince(messages, sinceMs) {
  const last = [...(messages ?? [])].reverse().find((m) => m?.kind === 'assistant' && typeof m.text === 'string' && m.text.trim());
  if (!last) return false;
  const ts = Number(last.ts);
  return /\?\s*$/.test(last.text.trim()) && (!Number.isFinite(ts) || ts > sinceMs);
}

const KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const keyOf = (host, id) => {
  if (!KEY_RE.test(host ?? '') || !KEY_RE.test(id ?? '')) throw new HttpError('invalid session', 400);
  return `${host}/${id}`;
};

/** One line of the latency log: only numbers and short strings of the browser's record. */
export function cleanLatency(rec) {
  const out = {};
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return out;
  for (const [k, v] of Object.entries(rec)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v);
    else if (typeof v === 'string' && v.length <= 64) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/**
 * @param o.enabled       the `live` feature is switched on (web.features.live)
 * @param o.getKey        async () => the OpenAI speech-to-text key | null (Realtime transcription)
 * @param o.claudeBin     the claude binary (null: none on this host)
 * @param o.language      the transcription language (web.voice.language), or null
 * @param o.model/effort  the talker's (web.live.model / web.live.effort)
 * @param o.latencyFile   where each turn's latency record is appended (JSON lines)
 */
export function createLive({ enabled = true, getKey, claudeBin = 'claude', language = null, model = null, effort = null, latencyFile = null, createTalk = createAgentTalk, fetchImpl = globalThis.fetch, now = Date.now, log = () => {} }) {
  const talkerModel = model || DEFAULT_MODEL;
  const talkerEffort = effort || DEFAULT_EFFORT;
  let api = null;
  const lives = new Map();

  async function call(method, pathname, body) {
    if (!api) throw new HttpError('live voice is not wired to the API yet', 503);
    const r = await api(method, pathname, body);
    if (r.status >= 400) throw new HttpError(r.body?.error || `HTTP ${r.status}`, r.status);
    return r.body;
  }
  const sessionPath = (e) => `/api/hosts/${encodeURIComponent(e.host)}/sessions/${encodeURIComponent(e.id)}`;

  async function missing() {
    const lines = [];
    if (!(await getKey?.())) lines.push('OPENAI_SPEECH_TO_TEXT_API_KEY (live transcription runs on OpenAI Realtime)');
    if (!claudeBin) lines.push('claude on this host (the talker)');
    return lines;
  }

  function need(key) {
    if (!enabled) throw new HttpError('Live voice is switched off (web.features.live)', 409);
    const e = key ? lives.get(key) : null;
    if (key && !e) throw new HttpError('live voice is not started for this session', 409);
    return e;
  }

  /** POST /api/live/token → a short-lived OpenAI Realtime transcription token for the browser. */
  async function token() {
    need(null);
    const key = await getKey?.();
    if (!key) throw new HttpError('live voice needs OPENAI_SPEECH_TO_TEXT_API_KEY on this server', 501);
    const transcription = { model: TRANSCRIBE_MODEL, ...(language ? { language } : {}) };
    const session = { type: 'transcription', audio: { input: { transcription, turn_detection: { type: 'semantic_vad', eagerness: 'high' }, noise_reduction: { type: 'near_field' } } } };
    let r;
    try {
      r = await fetchImpl(CLIENT_SECRETS_URL, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ session }), signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      throw new HttpError(`transcription service unreachable: ${err?.message ?? err}`, 502);
    }
    const body = await r.json().catch(() => null);
    if (!r.ok || typeof body?.value !== 'string') throw new HttpError(`transcription token failed: ${body?.error?.message ?? `HTTP ${r.status}`}`, 502);
    return { value: body.value, expiresAt: body.expires_at ?? null, model: TRANSCRIBE_MODEL, language, pauseMarksMs: PAUSE_MARKS_MS };
  }

  /** POST …/start: the session's talker, started and warmed (once per session). */
  async function start(host, id) {
    const key = keyOf(host, id);
    need(null);
    let e = lives.get(key);
    if (!e) {
      if (!claudeBin) throw new HttpError('live voice needs claude on this server', 501);
      e = { key, host, id, heard: [], lastText: '', lastCallAt: 0, lastSaidAsked: false, busy: false, listener: null, tailSig: '', session: null, sessionAt: 0, touchedAt: now() };
      e.talk = createTalk({ agent: 'claude', model: talkerModel, effort: talkerEffort, instructions: LIVE_BRIEF, mode: 'plain', prewarm: true, tools: [], bins: { claude: claudeBin }, onEvent: (ev) => e.listener?.(ev) });
      lives.set(key, e);
      const t0 = now();
      e.ready = e.talk.ready.then(
        () => log(`live: ${key}: talker ready (${talkerModel}, effort ${talkerEffort}) in ${now() - t0} ms`),
        (err) => {
          lives.delete(key);
          e.talk.close();
          throw new HttpError(`the talker did not start: ${err?.message ?? err}`, 502);
        },
      );
    }
    e.touchedAt = now();
    await e.ready;
    return { host, id, model: talkerModel, effort: talkerEffort };
  }

  /** The session's status and messages, read at most every SESSION_FRESH_MS. */
  async function sessionOf(e) {
    if (e.session && now() - e.sessionAt < SESSION_FRESH_MS) return e.session;
    try {
      const r = await call('GET', `${sessionPath(e)}/messages?limit=20`);
      e.session = { status: r?.status ?? 'unknown', messages: Array.isArray(r?.messages) ? r.messages : [] };
    } catch (err) {
      e.session = { status: 'unknown', messages: [], error: err?.message ?? String(err) };
    }
    e.sessionAt = now();
    return e.session;
  }

  /**
   * POST …/turn { text?, silentMs, force? }: `text` is a new finished utterance; without one, the
   * silence after the last one grew. Answers `{ called: false }` while no reply is due, else streams
   * JSON lines: `decision`, then each `sentence` as it is written, then `done`.
   */
  async function turn(host, id, body) {
    const e = need(keyOf(host, id));
    e.touchedAt = now();
    const t0 = now();
    const text = typeof body?.text === 'string' ? body.text.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX) : '';
    const silentMs = Math.max(0, Number(body?.silentMs) || 0);
    const force = body?.force === true;
    if (text) {
      e.heard.push(text);
      e.lastText = text;
    }
    if (e.busy) return { called: false, busy: true };
    const session = await sessionOf(e);
    const sessionAsked = e.lastSaidAsked || sessionAskedSince(session.messages, e.lastCallAt);
    const rule = liveRule(e.lastText, silentMs, { sessionAsked, force });
    if (!rule || (!force && !e.heard.length)) return { called: false };
    e.busy = true;
    const lines = [];
    const tail = tailText(session.messages);
    if (tail && tail !== e.tailSig) {
      lines.push(`[session status: ${session.status}; its latest messages]\n${tail}`);
      e.tailSig = tail;
    } else lines.push(`[session status: ${session.status}]`);
    e.heard.forEach((h, i) => lines.push(i === e.heard.length - 1 ? `User (silent ${(silentMs / 1000).toFixed(1)} s so far): ${h}` : `User: ${h}`));
    if (force) lines.push('[the user tapped "answer now"]');
    const message = lines.join('\n');
    e.heard = [];
    e.lastText = '';
    e.lastCallAt = now();
    const ruleMs = now() - t0;
    return { stream: streamTurn(e, message, { rule, ruleMs, t0 }) };
  }

  async function* streamTurn(e, message, { rule, ruleMs, t0 }) {
    const pending = [];
    let wake = null;
    const push = (x) => {
      pending.push(x);
      wake?.();
    };
    let buffer = '';
    let firstSentenceMs = null;
    let streamed = false;
    let afterTask = false;
    e.listener = (ev) => {
      if (ev.type !== 'delta') return;
      streamed = true;
      if (afterTask) return;
      buffer += ev.text;
      const { done, rest, ended } = takeSentences(buffer);
      afterTask = ended;
      for (const s of done) {
        firstSentenceMs ??= now() - t0;
        push({ type: 'sentence', text: s });
      }
      // What is left, from the start of its unfinished sentence (or nothing after a TASK line).
      buffer = rest;
    };
    let finished = false;
    let result = null;
    e.talk.send(message).then(
      (r) => {
        result = r;
        finished = true;
        wake?.();
      },
      (err) => {
        result = { text: '', error: err?.message ?? String(err), ms: {} };
        finished = true;
        wake?.();
      },
    );
    try {
      yield `${JSON.stringify({ type: 'decision', rule })}\n`;
      while (!finished || pending.length) {
        if (!pending.length) await new Promise((r) => (wake = r));
        wake = null;
        while (pending.length) yield `${JSON.stringify(pending.shift())}\n`;
      }
      e.listener = null;
      const { say, task } = parseReply(result.text);
      // The last sentence has no space after it: it is whole only once the turn ended. A turn that
      // streamed nothing (no deltas) is read whole.
      const last = buffer.trim();
      const tail = streamed ? (last && !/^\.+$/.test(last) && !/^TASK:/.test(last) ? [last] : []) : say ? [say] : [];
      for (const s of tail) {
        firstSentenceMs ??= now() - t0;
        yield `${JSON.stringify({ type: 'sentence', text: s })}\n`;
      }
      let queued = false;
      let queueError = null;
      if (task) {
        try {
          await call('POST', `${sessionPath(e)}/queue`, { text: `${TASK_PREFIX}${task}` });
          queued = true;
        } catch (err) {
          queueError = err?.message ?? String(err);
        }
      }
      e.lastSaidAsked = /\?\s*$/.test(say);
      const ms = { rule: ruleMs, ttft: result.ms?.ttft ?? null, firstSentence: firstSentenceMs, talker: result.ms?.total ?? null, total: now() - t0 };
      log(`live: ${e.key}: ${rule} → ${say ? (task ? 'spoke + task' : 'spoke') : task ? 'task' : 'silent'}; rule ${ms.rule} ms, first word ${ms.ttft ?? '-'} ms, first sentence ${ms.firstSentence ?? '-'} ms, talker ${ms.talker ?? '-'} ms${result.error ? ` — ${result.error}` : ''}`);
      yield `${JSON.stringify({ type: 'done', rule, say, task, queued, ...(queueError ? { queueError } : {}), ...(result.error ? { error: result.error } : {}), ms })}\n`;
    } finally {
      e.listener = null;
      e.busy = false;
    }
  }

  /** POST …/interrupt: the user talks over the reply; the talker's turn stops. */
  function interrupt(host, id) {
    const e = need(keyOf(host, id));
    if (e.busy) e.talk.interrupt();
    return { interrupted: e.busy };
  }

  function stop(host, id) {
    const key = keyOf(host, id);
    const e = lives.get(key);
    if (e) {
      e.talk.close();
      lives.delete(key);
    }
    return { stopped: Boolean(e) };
  }

  /** POST …/latency: one turn's timings as the browser measured them, logged and kept. */
  function latency(host, id, rec) {
    const key = keyOf(host, id);
    const line = { at: new Date(now()).toISOString(), session: key, model: talkerModel, ...cleanLatency(rec) };
    log(`live: ${key}: latency ${JSON.stringify(line)}`);
    if (latencyFile) {
      try {
        fs.mkdirSync(path.dirname(latencyFile), { recursive: true });
        fs.appendFileSync(latencyFile, `${JSON.stringify(line)}\n`);
      } catch (err) {
        log(`live: latency log: ${err?.message ?? err}`);
      }
    }
    return { ok: true };
  }

  const reaper = setInterval(() => {
    for (const e of lives.values()) if (!e.busy && now() - e.touchedAt > IDLE_CLOSE_MS) stop(e.host, e.id);
  }, 60_000);
  reaper.unref?.();

  return {
    enabled,
    model: talkerModel,
    effort: talkerEffort,
    missing,
    token,
    start,
    turn,
    interrupt,
    stop,
    latency,
    active: () => [...lives.keys()],
    setHostApi(fn) {
      api = fn;
    },
    closeAll() {
      clearInterval(reaper);
      for (const e of lives.values()) e.talk.close();
      lives.clear();
    },
  };
}
