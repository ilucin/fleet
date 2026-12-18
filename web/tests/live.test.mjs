// Live voice: a meeting of kind `live` — brief, hold, ask, end and delete, abandon (plain/internal/features/live.plain).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createLive } from '../lib/live.mjs';
import { createMeetings, LIVE_IDLE_MS } from '../lib/meetings.mjs';
import { createMemos } from '../lib/memos.mjs';

const REC = '20261217-140000-ab12';
const T0 = new Date(2026, 11, 17, 14, 0, 0).getTime();
const KEY = 'workstation/abc123';

function audioReq(body) {
  const req = Readable.from([Buffer.from(body)]);
  req.headers = { 'content-type': 'audio/webm', 'content-length': String(Buffer.byteLength(body)) };
  return req;
}

function fakeHost() {
  const q = [];
  let n = 0;
  // `down`: the session's host answers 503, as a timed-out discovery does.
  const state = { down: false };
  const api = async (method, pathname, body) => {
    if (state.down) return { status: 503, body: { error: 'session discovery failed: fleet list timed out after 8s' } };
    const m = /^\/api\/hosts\/workstation\/sessions\/abc123\/queue(?:\/([^/?]+)(?:\/(move))?)?/.exec(pathname);
    if (!m) return { status: 404, body: { error: 'unknown session' } };
    const view = () => ({ items: q.map((it) => ({ ...it })) });
    if (!m[1]) {
      if (method === 'GET') return { status: 200, body: view() };
      const item = { id: `q-${++n}`, text: body.text };
      q.push(item);
      return { status: 200, body: { item, ...view() } };
    }
    const i = q.findIndex((it) => it.id === m[1]);
    if (m[2] === 'move') q.splice(body.to, 0, q.splice(i, 1)[0]);
    else if (method === 'DELETE') q.splice(i, 1);
    else q[i].text = body.text;
    return { status: 200, body: view() };
  };
  return { api, q, state };
}

function setup({ fail = new Set() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-live-'));
  let clock = T0;
  const now = () => clock;
  const transcriber = {
    transcribeAudio: async (audio) => {
      if (fail.has(String(audio))) throw new Error('transcription timed out');
      return { text: `said ${audio}` };
    },
  };
  const timers = [];
  const memos = createMemos({ dir: path.join(root, 'memos'), audioDir: path.join(root, 'audio'), transcriber, now });
  const host = fakeHost();
  const meetings = createMeetings({ store: memos.store, hostApi: host.api, now, sleep: async (ms) => void (clock += ms), askWaitMs: 3000, setTimer: (fn, ms) => timers.push({ fn, ms }) });
  memos.setMeetings(meetings);
  const live = createLive({ enabled: true, meetings });
  after(() => live.closeAll());
  const put = async (n) => {
    await memos.putSegment(REC, n, audioReq(`seg${n}`), { at: T0 + n * 20_000 });
    await new Promise((r) => setTimeout(r, 20));
  };
  /** Run the retry timers set so far, after their wait. */
  const fire = async () => {
    for (const t of timers.splice(0)) {
      clock += t.ms;
      t.fn();
    }
    await new Promise((r) => setTimeout(r, 20));
  };
  return { root, memos, meetings, live, host, put, fire, timers, texts: () => host.q.map((it) => it.text), tick: (ms) => (clock += ms) };
}
const cleanups = [];
const after = (fn) => cleanups.push(fn);
test.afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

test('start queues the Live brief once; segments arrive as `Fleet live` transcript prompts', async () => {
  const { live, put, texts } = setup();
  assert.deepEqual(await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' }), { rec: REC, session: { host: 'workstation', id: 'abc123' } });
  assert.deepEqual(await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' }), { rec: REC, session: { host: 'workstation', id: 'abc123' } });
  assert.equal(texts().length, 1);
  assert.match(texts()[0], new RegExp(`^\\[Fleet live ${REC} · start\\]`));
  assert.match(texts()[0], /subagent/);
  await put(0);
  assert.match(texts()[1], new RegExp(`^\\[Fleet live ${REC} · transcript .*\\]\\n\\[14:00:00\\] said seg0$`));
});

test('held, segments are transcribed but not sent; Answer sends them all as one ask and releases', async () => {
  const { live, meetings, memos, put, texts } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await put(0);
  assert.deepEqual(await live.handle(REC, 'hold', { hold: true }), { rec: REC, hold: true });
  await put(1);
  await put(2);
  assert.equal(texts().length, 2, 'nothing more while held');
  assert.equal((await memos.store.readMeta(REC)).sent, 1);
  assert.deepEqual(await meetings.ask(REC, { segment: 2 }), { queued: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(texts().length, 2, 'the waiting transcript prompt goes into the ask');
  assert.equal(texts()[1], `[Fleet live ${REC} · ask]\n[14:00:00] said seg0\n[14:00:20] said seg1\n[14:00:40] said seg2`);
  const meta = await memos.store.readMeta(REC);
  assert.equal(meta.hold, false);
  assert.equal(meta.sent, 3);
});

test('release without an ask sends the gathered lines as a transcript prompt', async () => {
  const { live, put, texts } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await live.handle(REC, 'hold', { hold: true });
  await put(0);
  await put(1);
  await live.handle(REC, 'hold', { hold: false });
  assert.equal(texts().length, 2);
  assert.match(texts()[1], /said seg0\n\[14:00:20\] said seg1$/);
});

test('end queues the unsent lines and the end line, then deletes the recording', async () => {
  const { live, put, texts, root } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await live.handle(REC, 'hold', { hold: true });
  await put(0);
  assert.deepEqual(await live.handle(REC, 'end'), { rec: REC, ended: true });
  assert.equal(texts().at(-1), `[Fleet live ${REC} · end] Live voice ended.`);
  assert.match(texts().at(-2), /said seg0/);
  assert.equal(fs.existsSync(path.join(root, 'audio', REC)), false);
  await assert.rejects(live.handle(REC, 'beat'), /no such live voice/);
});

test('a Live with no segment and no beat for 5 minutes ends; a beat keeps it', async () => {
  const s = setup();
  await s.live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  s.tick(LIVE_IDLE_MS - 1000);
  await s.live.handle(REC, 'beat');
  s.tick(LIVE_IDLE_MS - 1000);
  await s.meetings.sweepLive();
  assert.equal(s.texts().length, 1, 'still running');
  s.tick(2000);
  await s.meetings.sweepLive();
  assert.equal(s.texts().at(-1), `[Fleet live ${REC} · end] Live voice ended.`);
  assert.equal(fs.existsSync(path.join(s.root, 'audio', REC)), false);
});

test('a session in a running Live is in an active meeting, however long it is quiet', async () => {
  const s = setup();
  await s.live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  s.tick(60 * 60 * 1000);
  await assert.rejects(s.meetings.link('20261217-150000-cd34', { host: 'workstation', id: 'abc123' }), /already in meeting/);
});

test('switched off, or a bad recording id', async () => {
  const off = createLive({ enabled: false, meetings: {} });
  await assert.rejects(off.handle(REC, 'start', {}), /Live voice is switched off \(web.features.live\)/);
  const { live } = setup();
  await assert.rejects(live.handle('../x', 'start', {}), /invalid recording/);
  await assert.rejects(live.handle(REC, 'hold', { hold: true }), /no such live voice/);
});

test('a segment ends at its own `end` when the recorder sent one, not 30 s after its start', async () => {
  const s = setup();
  await s.live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await s.memos.putSegment(REC, 0, audioReq('seg0'), { at: T0, end: T0 + 12_000 });
  await new Promise((r) => setTimeout(r, 20));
  assert.match(s.texts()[1], /transcript 14:00:00–14:00:12\]/);
});

test('a transcript the session\'s host did not take is tried again on a timer, not only at the next segment', async () => {
  const { live, host, put, fire, timers, texts } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  host.state.down = true;
  await put(0);
  assert.equal(texts().length, 1, 'only the brief');
  assert.equal(timers.length, 1);
  await fire();
  assert.equal(texts().length, 1, 'still down');
  host.state.down = false;
  await fire();
  assert.equal(texts().length, 2);
  assert.match(texts()[1], /said seg0$/);
  assert.equal(timers.length, 0, 'no retry once it went in');
});

test('an ask the session\'s host did not take is tried again, not dropped', async () => {
  const { live, meetings, host, put, texts } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await put(0);
  // The host answers 503 three times, then takes it (the fake sleep moves the clock).
  let polls = 0;
  const api = host.api;
  meetings.setHostApi(async (method, pathname, body) => (++polls <= 3 ? { status: 503, body: { error: 'session discovery failed: fleet list timed out after 8s' } } : api(method, pathname, body)));
  await meetings.ask(REC, { segment: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(texts().at(-1), `[Fleet live ${REC} · ask]\n[14:00:00] said seg0`);
});

test('a Live ask with nothing new since the last transcript says so', async () => {
  const { live, meetings, put, texts } = setup();
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await put(0);
  await meetings.ask(REC, { segment: 0 });
  await new Promise((r) => setTimeout(r, 30));
  await meetings.ask(REC, { segment: 0 });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(texts().includes(`[Fleet live ${REC} · ask]\n(Nothing new since the last transcript: answer what the user said there.)`));
});

test('a Live segment that failed or was lost does not hold the ones after it', async () => {
  const { live, memos, put, texts } = setup({ fail: new Set(['seg1']) });
  await live.handle(REC, 'start', { host: 'workstation', id: 'abc123' });
  await put(0);
  await put(1);
  await put(2);
  // Segment 3 never arrives (the recorder had no audio for it); 4 does.
  await put(4);
  const all = texts().slice(1).join('\n');
  assert.match(all, /said seg0/);
  assert.match(all, /\(not transcribed\)/);
  assert.match(all, /said seg2/);
  assert.match(all, /said seg4/);
  assert.equal((await memos.store.readMeta(REC)).sent, 5);
});
