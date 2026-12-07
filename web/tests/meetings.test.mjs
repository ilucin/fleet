// Meetings: a memo recording linked to a session — brief, transcript pushes through its queue, ask, end + summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { chunkLines, createMeetings, hms, parseTranscriptPrompt, summaryReply, transcriptPrompt } from '../lib/meetings.mjs';
import { createMemos, parseMemo } from '../lib/memos.mjs';

const REC = '20261207-140000-ab12';
const T0 = new Date(2026, 11, 7, 14, 0, 0).getTime();

function audioReq(body) {
  const req = Readable.from([Buffer.from(body)]);
  req.headers = { 'content-type': 'audio/webm', 'content-length': String(Buffer.byteLength(body)) };
  return req;
}

/** A fake API: one session's queue (and its chat), as the queue routes answer. */
function fakeHost({ sessions = ['workstation/abc123'] } = {}) {
  const queues = new Map(sessions.map((k) => [k, []]));
  const chat = { status: 'idle', messages: [] };
  let n = 0;
  const calls = [];
  const api = async (method, pathname, body) => {
    calls.push(`${method} ${pathname}`);
    const m = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/(queue|messages)(?:\/([^/?]+)(?:\/(move))?)?/.exec(pathname);
    const key = m && `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
    if (!m || !queues.has(key)) return { status: 404, body: { error: `unknown session: ${m?.[2]}` } };
    if (m[3] === 'messages') return { status: 200, body: chat };
    const q = queues.get(key);
    const view = () => ({ items: q.map((it) => ({ ...it })) });
    if (!m[4]) {
      if (method === 'GET') return { status: 200, body: view() };
      const item = { id: `q-${String(++n).padStart(6, '0')}`, text: body.text };
      q.push(item);
      return { status: 200, body: { item, ...view() } };
    }
    const i = q.findIndex((it) => it.id === m[4]);
    if (i < 0) return { status: 404, body: { error: 'no such queued message' } };
    if (m[5] === 'move') q.splice(body.to, 0, q.splice(i, 1)[0]);
    else if (method === 'DELETE') q.splice(i, 1);
    else q[i].text = body.text;
    return { status: 200, body: view() };
  };
  return { api, queues, chat, calls };
}

function setup({ fail = new Set(), host = fakeHost() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-meetings-'));
  let clock = T0 + 60_000;
  const now = () => clock;
  const transcriber = {
    async transcribeAudio(audio) {
      if (fail.has(audio.toString())) throw new Error('transcription timed out');
      return { text: `said ${audio.toString()}` };
    },
  };
  const memos = createMemos({ dir: path.join(root, 'memos'), audioDir: path.join(root, 'audio'), transcriber, ask: async () => 'Sync o API-ju', now });
  const meetings = createMeetings({ store: memos.store, hostApi: host.api, now, sleep: async (ms) => void (clock += ms), summaryPollMs: 1000, summaryWaitMs: 5000, askWaitMs: 3000 });
  memos.setMeetings(meetings);
  return { root, memos, meetings, host, tick: (ms) => (clock += ms) };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const put = async (memos, n, label = `seg${n}`) => {
  await memos.putSegment(REC, n, audioReq(label), { at: T0 + n * 30_000 });
  await settle();
};
const queueOf = (host, key = 'workstation/abc123') => host.queues.get(key).map((it) => it.text);

test('helpers: transcript prompts parse back, long line lists are split under the budget', () => {
  const lines = [
    { start: '14:00:00', end: '14:00:30', text: 'one' },
    { start: '14:00:30', end: '14:01:00', text: 'two' },
  ];
  const text = transcriptPrompt(REC, lines);
  assert.equal(text, `[Fleet meeting ${REC} · transcript 14:00:00–14:01:00]\n[14:00:00] one\n[14:00:30] two`);
  assert.deepEqual(parseTranscriptPrompt(REC, text), { from: '14:00:00', to: '14:01:00', lines: [{ ...lines[0], end: '14:00:00' }, lines[1]] });
  const many = Array.from({ length: 40 }, (_, i) => ({ start: '14:00:00', end: '14:00:30', text: 'x'.repeat(400) + i }));
  const pieces = chunkLines(many);
  assert.ok(pieces.length > 1);
  for (const p of pieces) assert.ok(transcriptPrompt(REC, p).length <= 7000);
  assert.equal(pieces.flat().length, 40);
});

test('linking queues the brief and the transcript so far, then each segment as it is transcribed', async () => {
  const { memos, meetings, host } = setup();
  for (let n = 0; n < 6; n++) await put(memos, n);
  const r = await meetings.link(REC, { host: 'workstation', id: 'abc123' });
  assert.deepEqual(r, { rec: REC, session: { host: 'workstation', id: 'abc123' }, sent: 6 });
  const [brief, transcript] = queueOf(host);
  assert.match(brief, new RegExp(`^\\[Fleet meeting ${REC} · start\\]`));
  assert.match(brief, /background/);
  assert.equal(transcript.split('\n').length, 7);
  assert.match(transcript, new RegExp(`transcript ${hms(T0)}–${hms(T0 + 180_000)}\\]`));

  // Busy session: three more segments land in the one waiting transcript prompt.
  for (let n = 6; n < 9; n++) await put(memos, n);
  const q = queueOf(host);
  assert.equal(q.length, 2);
  assert.equal(q[1].split('\n').length, 10);
  assert.match(q[1], /\[14:04:00\] said seg8$/);
});

test('a session in another active meeting is refused; an unknown one is a 404', async () => {
  const { memos, meetings } = setup();
  await put(memos, 0);
  await meetings.link(REC, { host: 'workstation', id: 'abc123' });
  await assert.rejects(meetings.link('20261207-150000-cd34', { host: 'workstation', id: 'abc123' }), { status: 409, message: `this session is already in meeting ${REC}` });
  await assert.rejects(meetings.link('20261207-150000-cd34', { host: 'workstation', id: 'nope' }), { status: 404 });
});

test('a failed segment holds the ones after it until the end', async () => {
  const { memos, meetings, host } = setup({ fail: new Set(['seg1']) });
  await meetings.link(REC, { host: 'workstation', id: 'abc123' });
  await put(memos, 0);
  await put(memos, 1);
  await put(memos, 2);
  const q = queueOf(host);
  assert.equal(q.length, 2);
  assert.doesNotMatch(q[1], /seg2/);
});

test('ask: cut segments are waited for, the waiting transcript joins it, and it goes first', async () => {
  const { memos, meetings, host } = setup();
  await meetings.link(REC, { host: 'workstation', id: 'abc123' });
  host.queues.get('workstation/abc123').length = 0; // the brief went in
  host.queues.get('workstation/abc123').push({ id: 'q-other1', text: 'run the tests' });
  await put(memos, 0);
  assert.deepEqual(await meetings.ask(REC, { segment: 1, text: ' koliko   bugova? ' }), { queued: true });
  await put(memos, 1, 'Fleete koliko smo bugova zatvorili');
  await settle();
  await settle();
  const q = queueOf(host);
  assert.equal(q.length, 2);
  assert.equal(q[0], [`[Fleet meeting ${REC} · ask]`, '[14:00:00] said seg0', '[14:00:30] said Fleete koliko smo bugova zatvorili', 'Question: koliko bugova?'].join('\n'));
  assert.equal(q[1], 'run the tests');
  await assert.rejects(meetings.ask('20261207-150000-cd34', { segment: 0 }), { status: 409, message: 'this recording has no session' });
});

test('end: the end prompt is queued and the reply is written above the transcript, kept on a refinish', async () => {
  const { memos, meetings, host } = setup();
  await meetings.link(REC, { host: 'workstation', id: 'abc123' });
  await put(memos, 0);
  await put(memos, 1);
  host.queues.get('workstation/abc123').length = 0;
  // The session's chat once it has answered the end prompt.
  host.chat.messages = [
    { kind: 'user', text: `[Fleet meeting ${REC} · end]\n[14:00:00] said seg0` },
    { kind: 'assistant', text: 'Looking…', final: false },
    { kind: 'assistant', text: 'We agreed on API v2.\n\n- Ana: write the RFC' },
  ];
  const memo = await memos.finish(REC, { segments: 2, startedAt: T0, durationMs: 60_000 });
  assert.deepEqual(memo.session, { host: 'workstation', id: 'abc123' });
  for (let i = 0; i < 10; i++) await settle();
  assert.match(queueOf(host)[0], new RegExp(`^\\[Fleet meeting ${REC} · end\\]`));
  const file = fs.readFileSync(memo.path, 'utf8');
  const { meta, body } = parseMemo(file);
  assert.equal(meta.session, 'workstation/abc123');
  assert.match(body, /^\n?## Summary\n\nWe agreed on API v2\.\n\n- Ana: write the RFC\n\n## Transcript\n\nsaid seg0\n\nsaid seg1\n$/);
  const again = await memos.retry(memo.id);
  assert.match(again.transcript, /^## Summary\n\nWe agreed on API v2/);
});

test('summaryReply: only once idle, the last final reply after the end prompt', () => {
  const end = `[Fleet meeting ${REC} · end]\n[14:00:00] x`;
  const msgs = [
    { kind: 'user', text: end },
    { kind: 'assistant', text: 'Summary text' },
  ];
  assert.equal(summaryReply(REC, { status: 'busy', messages: msgs }), null);
  assert.equal(summaryReply(REC, { status: 'idle', messages: msgs }), 'Summary text');
  assert.equal(summaryReply(REC, { status: 'idle', messages: [{ kind: 'assistant', text: 'x' }] }), null);
});
