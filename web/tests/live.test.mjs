// Live voice (lib/live.mjs, plain/internal/features/live.plain): the rules that decide when the
// talker is asked, the talker's answer forms, the streamed turn, tasks into the session's queue,
// the latency log, the opt-in switch and the routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeArgs } from '../lib/agent-talk/claude.mjs';
import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { featureOn, featureSwitches, featuresView } from '../lib/features.mjs';
import { createFleet } from '../lib/fleet.mjs';
import { DEFAULT_MODEL, LIVE_BRIEF, TASK_PREFIX, cleanLatency, createLive, liveRule, parseReply, sessionAskedSince, tailText, takeSentences } from '../lib/live.mjs';

test('§live.rules: a question after 0.8 s, an answer to the session after 1 s, an instruction after 1.2 s, anything after 2.5 s', () => {
  assert.equal(liveRule('Šta si napravio, jel čekaš mene nešto?', 900), 'question');
  assert.equal(liveRule('Šta si napravio, jel čekaš mene nešto?', 500), null, 'still talking');
  assert.equal(liveRule('A šta se tebi čini, koliko to ima smisla', 900), 'question');
  assert.equal(liveRule('Fleete, pogledaj ovo', 900), 'question', 'named');
  assert.equal(liveRule('Da, definitivno.', 1100, { sessionAsked: true }), 'answer');
  assert.equal(liveRule('Da, definitivno.', 1100), null);
  assert.equal(liveRule('OK, mislim da taj PR onda za work možeš mergeat.', 1300), 'instruction');
  assert.equal(liveRule('Da, ajde prepričaj mi kako bi to otprilike funkcioniralo.', 1300), 'instruction');
  assert.equal(liveRule('Plain specifikacija je trebala biti odgovor na to.', 1900), null, 'mid-thought');
  assert.equal(liveRule('Plain specifikacija je trebala biti odgovor na to.', 2600), 'long-pause');
  assert.equal(liveRule('', 5000), null);
  assert.equal(liveRule('', 0, { force: true }), 'answer-now');
});

test('§live.reply-forms: `.` says nothing, a TASK line is the hand-over and is never read', () => {
  assert.deepEqual(parseReply('.'), { say: '', task: null });
  assert.deepEqual(parseReply('Mergeao sam ga.'), { say: 'Mergeao sam ga.', task: null });
  assert.deepEqual(parseReply('Može, krećem.\nTASK: merge PR #12'), { say: 'Može, krećem.', task: 'merge PR #12' });
  assert.deepEqual(parseReply('TASK: look up the CI run'), { say: '', task: 'look up the CI run' });
  assert.deepEqual(takeSentences('Da. Mergeam PR odmah. Još'), { done: ['Da.', 'Mergeam PR odmah.'], rest: 'Još', ended: false });
  assert.deepEqual(takeSentences('Može.\nTASK: merge it'), { done: ['Može.'], rest: '', ended: true });
  assert.deepEqual(takeSentences('. '), { done: [], rest: '', ended: false });
  assert.match(LIVE_BRIEF, /`\.` alone/);
});

test('§live.session-context: the latest final messages as User/Session lines; a question the session asked since the last turn', () => {
  const messages = [
    { kind: 'user', text: 'Ajmo riješiti ovo', ts: '1' },
    { kind: 'assistant', text: 'Napravio sam promjenu.\n\nPR je otvoren.', ts: '2' },
    { kind: 'user', text: 'queued one', queued: true },
    { kind: 'tool', text: 'ls' },
    { kind: 'assistant', text: 'Da ga mergeam?', ts: '5' },
  ];
  assert.equal(tailText(messages), 'User: Ajmo riješiti ovo\nSession: Napravio sam promjenu. PR je otvoren.\nSession: Da ga mergeam?');
  assert.equal(tailText([{ kind: 'assistant', text: 'x'.repeat(500) }], { chars: 10 }), `Session: ${'x'.repeat(10)}…`);
  assert.equal(sessionAskedSince(messages, 4), true);
  assert.equal(sessionAskedSince(messages, 5), false, 'asked before the last turn');
  assert.equal(sessionAskedSince(messages.slice(0, 2), 0), false);
});

test('§live.latency-log: only short keys with numbers, short strings and booleans are kept', () => {
  assert.deepEqual(cleanLatency({ speechToTranscript: 412.4, rule: 'question', spoke: true, 'bad key': 1, nested: { a: 1 }, long: 'x'.repeat(100) }), { speechToTranscript: 412, rule: 'question', spoke: true });
  assert.deepEqual(cleanLatency(null), {});
});

test('§live.opt-in: absent is off, true is on; the talker model defaults to Sonnet 5.5; web.live is checked', () => {
  assert.equal(featureOn({}, 'live'), false);
  assert.equal(featureOn({ live: true }, 'live'), true);
  assert.equal(featureOn({}, 'memos'), true, 'the others stay absent = on');
  assert.deepEqual(featureSwitches({ live: true }), { live: true });
  const view = featuresView({}).find((f) => f.id === 'live');
  assert.deepEqual([view.enabled, view.beta], [false, true]);
  assert.deepEqual(view.settings.map((s) => s.key), ['web.live.model', 'web.live.effort']);
  assert.equal(DEFAULT_MODEL, 'claude-sonnet-5-5');
  const c = normalizeConfig({ self: 'laptop', web: { live: { model: 'claude-haiku-5-5', effort: 'medium' } } }, { env: {}, home: '/home/t' });
  assert.deepEqual(c.live, { model: 'claude-haiku-5-5', effort: 'medium' });
  assert.throws(() => normalizeConfig({ self: 'laptop', web: { live: { effort: 'turbo' } } }, { env: {}, home: '/home/t' }), /web\.live\.effort must be one of low/);
  assert.throws(() => normalizeConfig({ self: 'laptop', web: { live: 'x' } }, { env: {}, home: '/home/t' }), /web\.live must be an object/);
  assert.deepEqual(claudeArgs({ model: 'm', effort: 'low', instructions: 'i', socketPath: '/s' }).slice(-4), ['--model', 'm', '--effort', 'low']);
  assert.ok(!claudeArgs({ model: 'm', instructions: 'i', socketPath: '/s' }).includes('--effort'));
});

/** A fake agent-talk: answers each send with `replies`, streamed as deltas word by word. */
function fakeTalk(replies, made) {
  return (opts) => {
    const sent = [];
    let i = 0;
    const talk = {
      opts,
      sent,
      interrupted: 0,
      closed: false,
      ready: Promise.resolve(),
      async send(text) {
        sent.push(text);
        const reply = replies[i++] ?? '.';
        for (const w of reply.split(/(?<= )/)) opts.onEvent({ type: 'delta', text: w });
        return { text: reply, ms: { ttft: 5, total: 9 } };
      },
      interrupt() {
        talk.interrupted++;
      },
      close() {
        talk.closed = true;
      },
    };
    made.push(talk);
    return talk;
  };
}

async function readStream(stream) {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out.trim().split('\n').map((l) => JSON.parse(l));
}

function liveWith(t, { replies = [], enabled = true, messages = [], status = 'idle' } = {}) {
  const made = [];
  const calls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = createLive({ enabled, getKey: async () => 'sk-test', claudeBin: '/bin/claude', createTalk: fakeTalk(replies, made), latencyFile: path.join(dir, 'live-latency.jsonl'), now: () => 1000 });
  t.after(() => live.closeAll());
  live.setHostApi(async (method, pathname, body) => {
    calls.push([method, pathname, body]);
    if (pathname.endsWith('/messages?limit=20')) return { status: 200, body: { status, messages } };
    return { status: 200, body: {} };
  });
  return { live, made, calls, dir };
}

test('§live.turn: not due answers at once; due streams the decision, each sentence and done, with the session context once', async (t) => {
  const { live, made } = liveWith(t, { replies: ['Napravio sam promjenu. PR je otvoren.'], messages: [{ kind: 'assistant', text: 'PR je otvoren.', ts: '1' }] });
  const started = await live.start('laptop', 's1');
  assert.deepEqual(started, { host: 'laptop', id: 's1', model: 'claude-sonnet-5-5', effort: 'low' });
  assert.equal(made[0].opts.model, 'claude-sonnet-5-5');
  assert.equal(made[0].opts.instructions, LIVE_BRIEF);
  assert.deepEqual(await live.turn('laptop', 's1', { text: 'Ovako, imam jedan problem.', silentMs: 300 }), { called: false });
  const r = await live.turn('laptop', 's1', { text: 'Šta si napravio?', silentMs: 900 });
  const lines = await readStream(r.stream);
  assert.deepEqual(lines.map((l) => l.type), ['decision', 'sentence', 'sentence', 'done']);
  assert.deepEqual(lines.filter((l) => l.type === 'sentence').map((l) => l.text), ['Napravio sam promjenu.', 'PR je otvoren.']);
  const done = lines.at(-1);
  assert.deepEqual([done.rule, done.say, done.task, done.queued], ['question', 'Napravio sam promjenu. PR je otvoren.', null, false]);
  assert.deepEqual(Object.keys(done.ms), ['rule', 'ttft', 'firstSentence', 'talker', 'total']);
  assert.equal(made[0].sent[0], '[session status: idle; its latest messages]\nSession: PR je otvoren.\nUser: Ovako, imam jedan problem.\nUser (silent 0.9 s so far): Šta si napravio?');
});

test('§live.task: a TASK line goes to the session queue tagged [live]; `.` streams no sentence', async (t) => {
  const { live, calls } = liveWith(t, { replies: ['Može, mergeam.\nTASK: merge PR #12', '.'] });
  await live.start('laptop', 's1');
  const lines = await readStream((await live.turn('laptop', 's1', { text: 'Možeš mergeat taj PR.', silentMs: 1300 })).stream);
  assert.deepEqual(lines.filter((l) => l.type === 'sentence').map((l) => l.text), ['Može, mergeam.']);
  assert.deepEqual([lines.at(-1).task, lines.at(-1).queued], ['merge PR #12', true]);
  assert.deepEqual(calls.at(-1), ['POST', '/api/hosts/laptop/sessions/s1/queue', { text: `${TASK_PREFIX}merge PR #12` }]);
  const quiet = await readStream((await live.turn('laptop', 's1', { force: true })).stream);
  assert.deepEqual(quiet.map((l) => l.type), ['decision', 'done']);
  assert.equal(quiet[0].rule, 'answer-now');
});

test('§live.answer-to-session: after the session asks, a short yes reaches the talker at 1 s', async (t) => {
  const { live } = liveWith(t, { replies: ['Mergeam.'], messages: [{ kind: 'assistant', text: 'Da ga mergeam?', ts: '999999' }] });
  await live.start('laptop', 's1');
  const r = await live.turn('laptop', 's1', { text: 'Da, definitivno.', silentMs: 1000 });
  assert.equal((await readStream(r.stream))[0].rule, 'answer');
});

test('§live.lifecycle: off → 409; turn before start → 409; interrupt reaches the talker; stop closes it; latency is appended', async (t) => {
  const off = liveWith(t, { enabled: false }).live;
  await assert.rejects(off.token(), /Live voice is switched off \(web\.features\.live\)/);
  await assert.rejects(off.start('laptop', 's1'), (e) => e.status === 409);
  const { live, made, dir } = liveWith(t);
  await assert.rejects(live.turn('laptop', 's1', { text: 'hi' }), /not started/);
  await assert.rejects(live.start('laptop', '../x'), /invalid session/);
  await live.start('laptop', 's1');
  assert.deepEqual(live.interrupt('laptop', 's1'), { interrupted: false });
  assert.deepEqual(live.latency('laptop', 's1', { lastWordToFirstAudio: 1800.6, rule: 'question' }), { ok: true });
  const line = JSON.parse(fs.readFileSync(path.join(dir, 'live-latency.jsonl'), 'utf8'));
  assert.deepEqual([line.session, line.lastWordToFirstAudio, line.rule, line.model], ['laptop/s1', 1801, 'question', 'claude-sonnet-5-5']);
  assert.deepEqual(live.stop('laptop', 's1'), { stopped: true });
  assert.equal(made[0].closed, true);
});

test('§live.token: mints an OpenAI Realtime transcription session with semantic VAD and the language', async (t) => {
  const seen = [];
  const live = createLive({
    getKey: async () => 'sk-test',
    language: 'hr',
    fetchImpl: async (url, init) => {
      seen.push([url, init.headers.authorization, JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ value: 'ek_123', expires_at: 99 }) };
    },
  });
  t.after(() => live.closeAll());
  const r = await live.token();
  assert.deepEqual([r.value, r.expiresAt, r.model, r.language], ['ek_123', 99, 'gpt-4o-transcribe', 'hr']);
  assert.equal(seen[0][0], 'https://api.openai.com/v1/realtime/client_secrets');
  assert.equal(seen[0][1], 'Bearer sk-test');
  assert.deepEqual(seen[0][2].session.audio.input.transcription, { model: 'gpt-4o-transcribe', language: 'hr' });
  assert.equal(seen[0][2].session.audio.input.turn_detection.type, 'semantic_vad');
  const nokey = createLive({ getKey: async () => null });
  t.after(() => nokey.closeAll());
  await assert.rejects(nokey.token(), (e) => e.status === 501);
  assert.deepEqual(await nokey.missing(), ['OPENAI_SPEECH_TO_TEXT_API_KEY (live transcription runs on OpenAI Realtime)']);
});

test('§live.routes: POST only; the turn answers JSON when not due and JSON lines when due; settings say live', async (t) => {
  const made = [];
  const live = createLive({ getKey: async () => 'sk', claudeBin: '/bin/claude', createTalk: fakeTalk(['Evo.'], made) });
  const config = normalizeConfig({ self: 'laptop', web: { features: { live: true } } }, { env: {}, home: '/home/t' });
  const fleet = createFleet({ cli: { list: async () => [] }, self: 'laptop' });
  fleet.localHost = async () => ({ name: 'laptop', ok: true, sessions: [] });
  const api = createApi({ config, cli: { list: async () => [] }, fleet, backend: {}, transcripts: {}, spawner: {}, warmFleet: false, live });
  t.after(() => (api.stop(), live.closeAll()));
  const server = createHttpServer({ handleApi: (req, url) => api(req, url), uiDir: null });
  const url = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
  t.after(() => server.close());
  const post = (p, body) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  assert.equal((await fetch(`${url}/api/live/laptop/s1/start`)).status, 405);
  assert.equal((await post('/api/live/laptop/s1/start')).status, 200);
  assert.deepEqual(await (await post('/api/live/laptop/s1/turn', { text: 'hm', silentMs: 100 })).json(), { called: false });
  const due = await post('/api/live/laptop/s1/turn', { text: 'Kaj misliš?', silentMs: 900 });
  assert.match(due.headers.get('content-type'), /ndjson/);
  const types = (await due.text()).trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepEqual(types, ['decision', 'sentence', 'done']);
  assert.equal((await post('/api/live/laptop/s1/nope')).status, 404);
  const settings = await (await fetch(`${url}/api/settings`)).json();
  assert.deepEqual(settings.live, { enabled: true, model: 'claude-sonnet-5-5' });
  assert.equal(settings.features.find((f) => f.id === 'live').enabled, true);
});
