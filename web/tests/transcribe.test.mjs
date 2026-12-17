// Voice prompts: key lookup (env → Keychain), request validation and the OpenAI call (fetch mocked).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { KEY_NAME, audioType, buildPrompt, createKeySource, createTranscriber, keyterms, promptEcho, tooFastForAudio, voiceLogLine } from '../lib/transcribe.mjs';

function audioReq(body, type = 'audio/webm;codecs=opus') {
  const req = Readable.from([Buffer.from(body)]);
  req.headers = { 'content-type': type, 'content-length': String(Buffer.byteLength(body)) };
  return req;
}

function okFetch(calls, text = 'Pozdrav, fleet.') {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ text }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('audioType keeps known audio types, drops codecs and anything else', () => {
  assert.equal(audioType('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(audioType('Audio/MP4'), 'audio/mp4');
  assert.equal(audioType('application/json'), null);
  assert.equal(audioType(undefined), null);
});

test('buildPrompt appends the hint on one line, capped', () => {
  assert.match(buildPrompt(''), /latinica/);
  assert.match(buildPrompt('fix-auth,\n  api'), /latinica\. .* fix-auth, api$/);
  assert.ok(buildPrompt('x'.repeat(5000)).length < 700);
});

test('createKeySource: env first, then the Keychain; a hit is cached, a miss retried after a minute', async () => {
  assert.equal(await createKeySource({ env: { [KEY_NAME]: ' sk-env ' }, run: () => assert.fail('no keychain') })(), 'sk-env');

  let calls = 0;
  let t = 0;
  let stored = null;
  const run = async (bin, args) => {
    calls++;
    assert.equal(bin, 'security');
    assert.deepEqual(args, ['find-generic-password', '-s', KEY_NAME, '-w']);
    if (!stored) throw new Error('not found');
    return { stdout: `${stored}\n` };
  };
  const getKey = createKeySource({ env: {}, platform: 'darwin', run, now: () => t });
  assert.equal(await getKey(), null);
  assert.equal(await getKey(), null);
  assert.equal(calls, 1, 'a miss is cached');
  stored = 'sk-keychain';
  t = 61 * 1000;
  assert.equal(await getKey(), 'sk-keychain');
  assert.equal(await getKey(), 'sk-keychain');
  assert.equal(calls, 2, 'a hit is cached');

  assert.equal(await createKeySource({ env: {}, platform: 'linux', run })(), null);
});

test('transcribe sends model, prompt and the file to OpenAI and returns the text', async () => {
  const calls = [];
  const tr = createTranscriber({ getKey: async () => 'sk-test', fetch: okFetch(calls) });
  assert.equal(await tr.enabled(), true);
  const out = await tr.transcribe(audioReq('RIFFfake'), 'my-session, fleet');
  assert.deepEqual(out, { text: 'Pozdrav, fleet.', model: 'gpt-4o-transcribe' });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(init.headers.authorization, 'Bearer sk-test');
  const form = init.body;
  assert.equal(form.get('model'), 'gpt-4o-transcribe');
  assert.match(form.get('prompt'), /my-session, fleet$/);
  const file = form.get('file');
  assert.equal(file.name, 'voice.webm');
  assert.equal(file.type, 'audio/webm');
  assert.equal(await file.text(), 'RIFFfake');
});

test('promptEcho catches the prompt coming back instead of speech', () => {
  const prompt = buildPrompt('operator, fix-auth-login, api-rate-limits, web-dark-mode, em-weekly');
  // The prompt itself, whole or cut off.
  assert.ok(promptEcho(prompt, prompt));
  assert.ok(promptEcho(prompt.slice(0, 200), prompt));
  // Prose strung from its session names.
  assert.ok(promptEcho('Treba poboljšati fix-auth-login, a zatim api-rate-limits i web-dark-mode.', prompt));
  // Real speech, naming a session or two.
  assert.equal(promptEcho('Pogledaj fix-auth-login i javi što je s api-rate-limits.', prompt), false);
  assert.equal(promptEcho('Claude', prompt), false);
  assert.equal(promptEcho('', prompt), false);
});

test('transcribe returns no text for a prompt echo', async () => {
  const logs = [];
  const echo = buildPrompt('my-session, other-session');
  const tr = createTranscriber({ getKey: async () => 'sk-test', fetch: okFetch([], echo), log: (m) => logs.push(m) });
  assert.deepEqual(await tr.transcribe(audioReq('RIFFfake'), 'my-session, other-session'), { text: '', model: 'gpt-4o-transcribe' });
  assert.match(logs[0], /prompt echo/);
});

test('tooFastForAudio flags more words than the recording can hold', () => {
  // The operator bug: a sentence strung from a session name over a 0.7 s recording.
  assert.ok(tooFastForAudio('Coud možete li pregledati našu novu reviziju API-ja, public-plain-specs?', 700));
  // Ordinary speech, a short answer, and an unknown duration pass.
  assert.equal(tooFastForAudio('Imamo kakvih quick winova danas, skeniraj mi inbox.', 3500), false);
  assert.equal(tooFastForAudio('Da, mergeaj.', 400), false);
  assert.equal(tooFastForAudio('Coud možete li pregledati našu novu reviziju API-ja?', null), false);
  assert.equal(tooFastForAudio('Coud možete li pregledati našu novu reviziju API-ja?', 'abc'), false);
});

test('transcribe drops text too long for the recording and logs the recording size', async () => {
  const logs = [];
  const made = 'Coud možete li pregledati našu novu reviziju API-ja, public-plain-specs?';
  const tr = createTranscriber({ getKey: async () => 'sk-test', fetch: okFetch([], made), minBytes: 0, log: (m) => logs.push(m) });
  assert.deepEqual(await tr.transcribe(audioReq('RIFFfake'), 'api-public-plain-specs', '700'), { text: '', model: 'gpt-4o-transcribe' });
  assert.match(logs[0], /made-up text .*8 bytes, 700 ms/);
  assert.equal((await tr.transcribe(audioReq('RIFFfake'), 'api-public-plain-specs', '9000')).text, made);
  assert.match(logs[1], /^transcribe: \d+ chars from 8 bytes, 9000 ms/);
});

test('a recording that fails to transcribe is kept in keepDir', async () => {
  const keepDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-voice-')), 'failed');
  const fail = async () => new Response(JSON.stringify({ error: { message: 'Audio file might be corrupted or unsupported' } }), { status: 400 });
  const tr = createTranscriber({ getKey: async () => 'sk-test', fetch: fail, keepDir, now: () => new Date('2026-10-30T08:30:00Z') });
  await assert.rejects(tr.transcribe(audioReq('RIFFlong'), ''), (err) => err.status === 502 && /kept on the server/.test(err.message));
  assert.deepEqual(fs.readdirSync(keepDir), ['2026-10-30T08-30-00-000Z.webm']);
  assert.equal(fs.readFileSync(path.join(keepDir, '2026-10-30T08-30-00-000Z.webm'), 'utf8'), 'RIFFlong');
});

test('kept failed recordings older than 30 days are deleted when another is kept', async () => {
  const keepDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-voice-')), 'failed');
  fs.mkdirSync(keepDir);
  const at = new Date('2026-10-30T08:30:00Z');
  const day = 24 * 3600 * 1000;
  const old = path.join(keepDir, 'old.webm');
  const recent = path.join(keepDir, 'recent.webm');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(recent, 'y');
  fs.utimesSync(old, new Date(at - 31 * day), new Date(at - 31 * day));
  fs.utimesSync(recent, new Date(at - 29 * day), new Date(at - 29 * day));
  const fail = async () => new Response('{}', { status: 500 });
  const tr = createTranscriber({ getKey: async () => 'sk-test', fetch: fail, keepDir, now: () => at });
  await assert.rejects(tr.transcribe(audioReq('RIFFlong'), ''));
  assert.deepEqual(fs.readdirSync(keepDir).sort(), ['2026-10-30T08-30-00-000Z.webm', 'recent.webm']);
});

test('transcribe refuses without a key, non-audio, empty and oversized bodies', async () => {
  const noKey = createTranscriber({ getKey: async () => null, fetch: () => assert.fail('no call') });
  assert.equal(await noKey.enabled(), false);
  await assert.rejects(noKey.transcribe(audioReq('x'), ''), { status: 501 });

  const tr = createTranscriber({ getKey: async () => 'sk', maxBytes: 4, fetch: () => assert.fail('no call') });
  await assert.rejects(tr.transcribe(audioReq('x', 'text/plain'), ''), { status: 415 });
  await assert.rejects(tr.transcribe(audioReq(''), ''), { status: 400 });
  await assert.rejects(tr.transcribe(audioReq('too long'), ''), { status: 413 });
});

test('upstream errors become 502 (429 stays 429), never a 401 the UI would misread', async () => {
  const failing = (status) => async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status });
  const tr401 = createTranscriber({ getKey: async () => 'sk', fetch: failing(401) });
  await assert.rejects(tr401.transcribe(audioReq('abc'), ''), (err) => err.status === 502 && /Incorrect API key/.test(err.message));
  const tr429 = createTranscriber({ getKey: async () => 'sk', fetch: failing(429) });
  await assert.rejects(tr429.transcribe(audioReq('abc'), ''), { status: 429 });
  const down = createTranscriber({ getKey: async () => 'sk', fetch: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(down.transcribe(audioReq('abc'), ''), { status: 502 });
});

test('voiceLogLine: an event and flat values on one line, nothing else', () => {
  assert.equal(voiceLogLine({ event: 'stop', label: 'Operator', ms: 8123, peak: 0.00412, discarded: false }), 'stop label="Operator" ms=8123 peak=0.004 discarded=false');
  assert.equal(voiceLogLine({ event: 'x\nforged line', note: 'a\nb', nested: { a: 1 }, 'bad key': 1 }), 'xforgedline note="a b"');
  assert.equal(voiceLogLine({ ms: 1 }), null);
  assert.equal(voiceLogLine(null), null);
});

test('note logs the recorder event as a voice: line', () => {
  const lines = [];
  const t = createTranscriber({ getKey: async () => 'k', log: (l) => lines.push(l) });
  t.note({ event: 'start', label: 'Operator' });
  t.note({ nope: true });
  assert.deepEqual(lines, ['voice: start label="Operator"']);
});

test('a take of a second or more with only a header is refused before OpenAI', async () => {
  const logs = [];
  const tr = createTranscriber({ getKey: async () => 'sk', fetch: () => assert.fail('no call'), log: (m) => logs.push(m) });
  await assert.rejects(tr.transcribe(audioReq('\x1aE\xdf\xa3\x00'), '', '9940'), (err) => err.status === 422 && /no audio/.test(err.message));
  assert.match(logs[0], /refused \d+ bytes for 9940 ms/);
  // A slipped tap (or an unknown length) is still sent.
  const calls = [];
  const ok = createTranscriber({ getKey: async () => 'sk', fetch: okFetch(calls) });
  await ok.transcribe(audioReq('RIFFfake'), '', '600');
  await ok.transcribe(audioReq('RIFFfake'), '');
  assert.equal(calls.length, 2);
});

test('keepTakes saves transcribed takes with their text and keeps only the newest', async () => {
  const takesDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-voice-')), 'takes');
  let t = Date.parse('2026-12-01T10:00:00Z');
  const tr = createTranscriber({ getKey: async () => 'sk', fetch: okFetch([]), minBytes: 0, takesDir, keepTakes: 2, now: () => new Date((t += 1000)) });
  for (let i = 0; i < 3; i += 1) await tr.transcribe(audioReq('RIFFfake'), 'sess', '2000');
  const files = fs.readdirSync(takesDir).sort();
  assert.deepEqual(files, ['2026-12-01T10-00-02-000Z.json', '2026-12-01T10-00-02-000Z.webm', '2026-12-01T10-00-03-000Z.json', '2026-12-01T10-00-03-000Z.webm']);
  const meta = JSON.parse(fs.readFileSync(path.join(takesDir, files[0]), 'utf8'));
  assert.equal(meta.text, 'Pozdrav, fleet.');
  assert.equal(meta.durationMs, 2000);
  assert.match(meta.prompt, /sess$/);
  // Off by default: nothing written.
  const off = createTranscriber({ getKey: async () => 'sk', fetch: okFetch([]), minBytes: 0, takesDir: path.join(takesDir, 'off') });
  await off.transcribe(audioReq('RIFFfake'), '', '2000');
  assert.equal(fs.existsSync(path.join(takesDir, 'off')), false);
});

// Answers by endpoint: ElevenLabs or OpenAI, each a text or an HTTP error status.
function routedFetch(calls, { eleven = 'Napravi novi worktree.', openai = 'Napravi novi work tree.' } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    const answer = url.includes('elevenlabs') ? eleven : openai;
    if (typeof answer === 'number') return new Response(JSON.stringify({ detail: { message: 'quota exceeded' }, error: { message: 'boom' } }), { status: answer });
    return new Response(JSON.stringify({ text: answer }), { status: 200 });
  };
}

test('keyterms: base words, the prompt list and the hint words, cleaned and deduped', () => {
  const terms = keyterms({ hint: 'api-public-specs, fleet', prompt: 'x Pojmovi: Košara, R2-D2.' });
  for (const t of ['Claude', 'fleet', 'Košara', 'R2 D2', 'api', 'public', 'specs']) assert.ok(terms.includes(t), t);
  assert.equal(terms.filter((t) => t.toLowerCase() === 'fleet').length, 1);
  assert.ok(terms.every((t) => /^[\p{L}\p{N} ]+$/u.test(t)));
});

test('provider elevenlabs: Scribe transcribes, with the language and the session words as keyterms', async () => {
  const calls = [];
  const tr = createTranscriber({ getKey: async () => 'sk', getElevenKey: async () => 'xi', provider: 'elevenlabs', language: 'hr', minBytes: 0, fetch: routedFetch(calls) });
  assert.deepEqual(await tr.transcribe(audioReq('RIFFfake'), 'my-session, fleet', '2000'), { text: 'Napravi novi worktree.', model: 'scribe_v2' });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.equal(init.headers['xi-api-key'], 'xi');
  assert.equal(init.body.get('model_id'), 'scribe_v2');
  assert.equal(init.body.get('language_code'), 'hr');
  const terms = init.body.getAll('keyterms');
  assert.ok(terms.includes('session') && terms.includes('worktree'));
});

test('provider elevenlabs falls back to OpenAI when Scribe fails, and is off without its key', async () => {
  const logs = [];
  const calls = [];
  const tr = createTranscriber({ getKey: async () => 'sk', getElevenKey: async () => 'xi', provider: 'elevenlabs', minBytes: 0, fetch: routedFetch(calls, { eleven: 429 }), log: (m) => logs.push(m) });
  assert.deepEqual(await tr.transcribe(audioReq('RIFFfake'), '', '2000'), { text: 'Napravi novi work tree.', model: 'gpt-4o-transcribe' });
  assert.ok(logs.some((l) => /ElevenLabs failed .*falling back/.test(l)));
  // No ElevenLabs key: OpenAI straight away.
  const calls2 = [];
  const noXi = createTranscriber({ getKey: async () => 'sk', provider: 'elevenlabs', minBytes: 0, fetch: routedFetch(calls2) });
  assert.equal((await noXi.transcribe(audioReq('RIFFfake'), '', '2000')).model, 'gpt-4o-transcribe');
  assert.equal(calls2.length, 1);
  // Only an ElevenLabs key: still on.
  const onlyXi = createTranscriber({ getKey: async () => null, getElevenKey: async () => 'xi', provider: 'elevenlabs', minBytes: 0, fetch: routedFetch([]) });
  assert.equal(await onlyXi.enabled(), true);
  assert.equal((await onlyXi.transcribe(audioReq('RIFFfake'), '', '2000')).model, 'scribe_v2');
});

test('a kept take gets the other provider\'s text as alt, in the background', async () => {
  const takesDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-voice-')), 'takes');
  const tr = createTranscriber({ getKey: async () => 'sk', getElevenKey: async () => 'xi', provider: 'elevenlabs', minBytes: 0, takesDir, keepTakes: 5, fetch: routedFetch([]), now: () => new Date('2026-12-03T10:00:00Z') });
  await tr.transcribe(audioReq('RIFFfake'), 'sess', '2000');
  const json = path.join(takesDir, '2026-12-03T10-00-00-000Z.json');
  for (let i = 0; i < 50 && !JSON.parse(fs.readFileSync(json, 'utf8')).alt; i += 1) await new Promise((r) => setTimeout(r, 5));
  const meta = JSON.parse(fs.readFileSync(json, 'utf8'));
  assert.equal(meta.model, 'scribe_v2');
  assert.equal(meta.text, 'Napravi novi worktree.');
  assert.equal(meta.alt.model, 'gpt-4o-transcribe');
  assert.equal(meta.alt.text, 'Napravi novi work tree.');
});

test('contextEcho: the previous segment\'s last words back on a silent one', async () => {
  const { contextEcho } = await import('../lib/transcribe.mjs');
  assert.ok(contextEcho('Pa ajmo redom.', 'nego da je sve. Pa ajmo redom.'));
  assert.ok(!contextEcho('Pa ajmo redom.', 'Pa ajmo redom. I onda dalje.'));
  assert.ok(!contextEcho('Da.', 'Rekao je da.'));
  assert.ok(!contextEcho('Pa ajmo redom.', ''));
});
