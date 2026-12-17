// The shared Slack app (slack.shared): how a member scores load, picks the host for a new
// session, and routes the events its Socket Mode connection gets. Members, peers and Slack are fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.mjs';
import { createSlackBridge } from '../lib/slack.mjs';
import { createSharedRouter, isChannelMention, pick, score, usagePercents } from '../lib/slack-shared.mjs';

const NOW = Date.parse('2026-12-17T10:00:00Z');
const LATER = '2026-12-17T14:00:00Z';
const usage = (session, weekly) => ({
  limits: [
    { group: 'session', model: null, percent: session, resets_at: LATER },
    { group: 'weekly', model: null, percent: weekly, resets_at: LATER },
    { group: 'weekly', model: 'Fable', percent: 99, resets_at: LATER },
  ],
});
const load = ({ state = 'ok', perCore = 0.3, pressure = 'normal', working = 1, max = 6 } = {}) => ({ state, sample: { perCore, pressure }, working: { count: working, max } });

test('usagePercents: the highest live window of each group, scoped models left out', () => {
  assert.deepEqual(usagePercents(usage(40, 70), NOW), { session: 40, weekly: 70 });
  const passed = { limits: [{ group: 'session', model: null, percent: 99, resets_at: '2026-12-17T09:00:00Z' }] };
  assert.deepEqual(usagePercents(passed, NOW), { session: null, weekly: null });
  assert.deepEqual(usagePercents(null, NOW), { session: null, weekly: null });
});

test('score: usage, cpu, memory and busy weighed; critical load or full usage is not eligible', () => {
  const s = score('a', { load: load({ perCore: 0.75, working: 3, max: 6 }), usage: usage(50, 20) }, { now: NOW });
  assert.equal(s.eligible, true);
  assert.deepEqual([s.parts.usage, s.parts.cpu, s.parts.memory, s.parts.busy], [0.5, 0.5, 0, 0.5]);
  assert.equal(s.score, 0.4 * 0.5 + 0.2 * 0.5 + 0 + 0.2 * 0.5);
  assert.equal(score('a', { load: load({ state: 'critical' }), usage: null }, { now: NOW }).eligible, false);
  assert.deepEqual(score('a', { load: load(), usage: usage(96, 10) }, { now: NOW }).why, ['session 96%']);
  const hot = score('a', { load: load({ state: 'hot' }), usage: null }, { now: NOW });
  assert.equal(hot.eligible, true);
  assert.ok(hot.score >= 0.5);
  const down = score('a', { error: 'unreachable: timeout' });
  assert.deepEqual([down.reachable, down.eligible], [false, false]);
  // No load monitor, no usage read: nothing known counts as idle.
  assert.equal(score('a', { load: null, usage: null }).score, 0);
  // Weights from the config.
  assert.equal(score('a', { load: load({ perCore: 1.5 }), usage: null }, { weights: { cpu: 1, busy: 0 } }).score, 1);
});

test('pick: lowest eligible score; a tie goes to the preferred host; none with room → least loaded reachable', () => {
  const a = { host: 'a', reachable: true, eligible: true, score: 0.3 };
  const b = { host: 'b', reachable: true, eligible: true, score: 0.32 };
  const c = { host: 'c', reachable: true, eligible: true, score: 0.1 };
  assert.equal(pick([a, b, c]).host, 'c');
  assert.equal(pick([a, b], { user: 'U1', prefer: { U1: 'b' } }).host, 'b');
  assert.equal(pick([a, { ...b, score: 0.6 }], { user: 'U1', prefer: { U1: 'b' } }).host, 'a');
  const full = [{ ...a, eligible: false, score: 0.9 }, { ...b, eligible: false, score: 0.4 }];
  assert.deepEqual(pick(full), { host: 'b', reason: 'no member has room; least loaded', score: 0.4 });
  assert.equal(pick([{ host: 'a', reachable: false, eligible: false, score: Infinity }], { fallback: 'self' }).host, 'self');
});

test('isChannelMention: a person mentioning the app in a channel; not a DM, an edit or a bot', () => {
  const ev = { type: 'message', channel: 'C1', ts: '1.1', user: 'U1', text: 'hej <@UBOT> help' };
  assert.equal(isChannelMention(ev, 'UBOT'), true);
  assert.equal(isChannelMention({ ...ev, text: 'no mention' }, 'UBOT'), false);
  assert.equal(isChannelMention({ ...ev, channel: 'D1', channel_type: 'im' }, 'UBOT'), false);
  assert.equal(isChannelMention({ ...ev, subtype: 'message_changed' }, 'UBOT'), false);
  assert.equal(isChannelMention({ ...ev, bot_id: 'B1' }, 'UBOT'), false);
  assert.equal(isChannelMention(ev, null), false);
});

function fakeBridge({ covers = false } = {}) {
  const seen = { delivered: [], mentions: [] };
  return {
    seen,
    handleEvent: async (ev, opts) => void seen.delivered.push({ ts: ev.ts, opts }),
    mention: async (ev) => void seen.mentions.push(ev.ts),
    covers: async () => covers,
    botId: async () => 'UBOT',
    opens: async (ev) => ev.parent_user_id === 'UBOT' && !String(ev.text ?? '').includes('<@'),
  };
}

function router({ covers = {}, reads = {}, failStart = false, prefer = {} } = {}) {
  const calls = [];
  const bridge = fakeBridge({ covers: covers.a ?? false });
  const r = createSharedRouter({
    self: 'a',
    members: ['a', 'b', 'c'],
    bridge,
    prefer,
    now: () => NOW,
    peer: async (host, req) => {
      calls.push({ host, ...req });
      if (req.pathname === '/api/slack-shared/covers') return { status: 200, body: { covers: covers[host] ?? false } };
      if (req.pathname === '/api/slack-shared/start' && failStart) return { status: 502, body: { error: 'down' } };
      return { status: 200, body: { ok: true } };
    },
    readHost: async (host) => {
      if (reads[host] instanceof Error) throw reads[host];
      return reads[host] ?? { load: load(), usage: usage(10, 10) };
    },
  });
  return { r, bridge, calls };
}

const mention = { type: 'message', channel: 'C1', ts: '1700000000.000100', user: 'U1', text: '<@UBOT> pomozi' };

test('router: every event goes to every member, delivery only; a plain message starts nothing', async () => {
  const { r, bridge, calls } = router();
  await r.onEvent({ ...mention, text: 'just talking' });
  assert.deepEqual(calls.map((c) => [c.host, c.pathname]), [['b', '/api/slack-shared/event'], ['c', '/api/slack-shared/event']]);
  assert.deepEqual(bridge.seen.delivered, [{ ts: mention.ts, opts: { spawn: false } }]);
  assert.deepEqual(bridge.seen.mentions, []);
});

test('router: a mention no member covers opens a session on the least loaded member', async () => {
  const { r, bridge, calls } = router({
    reads: { a: { load: load({ working: 5 }), usage: usage(80, 50) }, b: { load: load({ working: 0 }), usage: usage(5, 5) }, c: new Error('timeout') },
  });
  await r.onEvent(mention);
  const start = calls.filter((c) => c.pathname === '/api/slack-shared/start');
  assert.deepEqual(start.map((c) => c.host), ['b']);
  assert.deepEqual(start[0].body, { ev: mention });
  assert.deepEqual(bridge.seen.mentions, []);
  const st = await r.status();
  assert.equal(st.lastPick.host, 'b');
  assert.equal(st.scores.find((s) => s.host === 'c').reachable, false);
});

test('router: this member when it is the least loaded; here too when the chosen member fails', async () => {
  const one = router({ reads: { a: { load: load({ working: 0 }), usage: usage(1, 1) }, b: { load: load({ working: 6 }), usage: usage(90, 90) }, c: { load: load({ state: 'critical' }), usage: null } } });
  await one.r.onEvent(mention);
  assert.deepEqual(one.bridge.seen.mentions, [mention.ts]);
  const two = router({ failStart: true, reads: { a: { load: load({ working: 6 }), usage: usage(90, 90) } } });
  await two.r.onEvent(mention);
  assert.deepEqual(two.bridge.seen.mentions, [mention.ts]);
});

test('router: a reply without a mention in a thread the app started opens a session on the least loaded member', async () => {
  const reply = { type: 'message', channel: 'C1', ts: '1700000000.000200', thread_ts: '1700000000.000001', parent_user_id: 'UBOT', user: 'U1', text: 'ajde slozi PR' };
  const { r, calls } = router({ reads: { a: { load: load({ working: 5 }), usage: usage(80, 50) }, b: { load: load({ working: 0 }), usage: usage(5, 5) }, c: { load: load({ working: 6 }), usage: usage(90, 90) } } });
  await r.onEvent(reply);
  assert.deepEqual(calls.filter((c) => c.pathname === '/api/slack-shared/start').map((c) => c.host), ['b']);
  const other = router();
  await other.r.onEvent({ ...reply, parent_user_id: 'U2' });
  assert.equal(other.calls.some((c) => c.pathname === '/api/slack-shared/start'), false);
});

test('router: a thread another member follows starts nothing (its session gets the message there)', async () => {
  const { r, bridge, calls } = router({ covers: { c: true } });
  await r.onEvent({ ...mention, thread_ts: '1700000000.000001' });
  assert.equal(calls.some((c) => c.pathname === '/api/slack-shared/start'), false);
  assert.deepEqual(bridge.seen.mentions, []);
  const here = router({ covers: { a: true } });
  await here.r.onEvent(mention);
  assert.equal(here.calls.some((c) => c.pathname === '/api/slack-shared/covers'), false);
  assert.deepEqual(here.bridge.seen.mentions, []);
});

test('bridge: spawn false delivers without opening; mention() opens linked through the shared app', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-slack-shared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spawns = [];
  const call = async (method) => {
    if (method === 'auth.test') return { ok: true, user_id: 'UBOT', bot_id: 'B1', team: 'Team', url: 'https://team.slack.com/' };
    if (method === 'chat.getPermalink') return { ok: true, permalink: 'https://team.slack.com/archives/C1/p1700000000000100' };
    if (method === 'users.info') return { ok: true, user: { id: 'U1', name: 'ana', profile: { display_name: 'Ana' } } };
    return { ok: true };
  };
  const bridge = createSlackBridge({
    settings: { owner: 'UOWNER', spawn: { host: 'a', from: 'anyone' } },
    self: 'a',
    app: 'shared',
    call,
    listSessions: async () => [],
    send: async () => {},
    spawn: async (host, body) => (spawns.push({ host, body }), { name: 's', slack: { id: 'sl-abcdef' } }),
    file: path.join(dir, 'links.json'),
    sleep: async () => {},
  });
  await bridge.handleEvent(mention, { spawn: false });
  await bridge.settled();
  assert.equal(spawns.length, 0);
  await bridge.mention(mention);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].host, 'a');
  assert.equal(spawns[0].body.slack.app, 'shared');
  assert.equal(spawns[0].body.slack.from, 'U1');
  assert.equal(await bridge.covers('C1', mention.ts), false);
  assert.equal(await bridge.hasLink('sl-abcdef'), false);
  assert.equal(await bridge.botId(), 'UBOT');
  // §slack.spawn-mention through the router: a reply in a thread the app started, not one in a person's thread
  const reply = { type: 'message', channel: 'C1', ts: '1700000000.000300', thread_ts: '1700000000.000001', parent_user_id: 'UBOT', user: 'U1', text: 'ajde slozi PR' };
  assert.equal(await bridge.opens(reply), true);
  assert.equal(await bridge.opens({ ...reply, parent_user_id: 'U2' }), false);
  assert.equal(await bridge.opens({ ...reply, text: '<@U2> what do you think?' }), false);
  assert.equal(await bridge.opens({ ...reply, channel: 'D1', channel_type: 'im' }), false);
  assert.equal(await bridge.opens(mention), true);
  await bridge.mention(reply);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].body.slack.reply, true);
  assert.equal(spawns[1].body.slack.app, 'shared');
});

test('config: slack.shared runs on its members only, spawns on itself, checks its fields', () => {
  const base = { hosts: { a: {}, b: {} } };
  const shared = { members: ['a', 'b'], owners: ['UOWNER1'], prefer: { UAAAAA1: 'b' }, weights: { cpu: 0.5 }, spawn: { host: 'b', dir: '~/work', from: 'anyone' } };
  const on = normalizeConfig({ ...base, self: 'a', slack: { shared } }, { env: {}, home: '/tmp/h' }).slack.shared;
  assert.equal(on.enabled, true);
  assert.equal(on.spawn.host, null);
  assert.equal(on.spawn.dir, '~/work');
  assert.deepEqual(on.prefer, { UAAAAA1: 'b' });
  assert.equal(normalizeConfig({ ...base, self: 'z', slack: { shared } }, { env: {}, home: '/tmp/h' }).slack.shared.enabled, false);
  assert.equal(normalizeConfig({ ...base, self: 'a', slack: { shared } }, { env: { FLEET_WEB_SLACK: '0' }, home: '/tmp/h' }).slack.shared.enabled, false);
  assert.equal(normalizeConfig({ ...base, self: 'a' }, { env: {}, home: '/tmp/h' }).slack.shared, null);
  assert.throws(() => normalizeConfig({ ...base, self: 'a', slack: { shared: { members: [] } } }, { env: {}, home: '/tmp/h' }), /members must be a list/);
  assert.throws(() => normalizeConfig({ ...base, self: 'a', slack: { shared: { members: ['a'], prefer: { UAAAAA1: 'z' } } } }, { env: {}, home: '/tmp/h' }), /prefer.UAAAAA1 must be a member/);
  assert.throws(() => normalizeConfig({ ...base, self: 'a', slack: { shared: { members: ['a'], weights: { gpu: 1 } } } }, { env: {}, home: '/tmp/h' }), /weights.gpu/);
});

test('api: /api/slack-shared routes on a member, 404 elsewhere; a shared link is served by the shared bridge', async (t) => {
  const { createApi } = await import('../lib/api.mjs');
  const { createHttpServer } = await import('../lib/app.mjs');
  const got = { events: [], starts: [], replies: [] };
  const slackShared = {
    status: async () => ({ enabled: true, links: [] }),
    covers: async (channel, threadTs) => channel === 'C1' && threadTs === '1.1',
    handleEvent: async (ev, opts) => void got.events.push({ ts: ev.ts, opts }),
    mention: async (ev) => void got.starts.push(ev.ts),
    hasLink: async (id) => id === 'sl-5ab1e0',
    reply: async (b) => (got.replies.push(b.link), { ok: true, link: b.link }),
    list: async () => ({ links: [] }),
  };
  const sharedRouter = { status: async () => ({ self: 'a', members: ['a', 'b'], scores: [] }) };
  const serve = async (config, deps) => {
    const api = createApi({ config: normalizeConfig(config, { env: {}, home: '/tmp/h' }), fleet: {}, backend: {}, transcripts: {}, spawner: {}, warmFleet: false, ...deps });
    t.after(() => api.stop());
    const server = createHttpServer({ handleApi: api, uiDir: null });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const member = await serve({ self: 'a', slack: { shared: { members: ['a', 'b'] } } }, { slackShared, sharedRouter });
  const other = await serve({ self: 'z' }, {});
  const call = async (u, method = 'GET', body) => {
    const res = await fetch(u, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call(`${other}/api/slack-shared`)).status, 404);
  const st = await call(`${member}/api/slack-shared`);
  assert.equal(st.status, 200);
  assert.deepEqual(st.body.router.members, ['a', 'b']);
  assert.equal((await call(`${member}/api/slack-shared/covers`, 'POST', { channel: 'C1', threadTs: '1.1' })).body.covers, true);
  assert.equal((await call(`${member}/api/slack-shared/covers`, 'POST', {})).status, 400);
  const ev = { type: 'message', channel: 'C1', ts: '2.2', user: 'U1', text: 'x' };
  assert.equal((await call(`${member}/api/slack-shared/event`, 'POST', { ev })).status, 200);
  assert.equal((await call(`${member}/api/slack-shared/start`, 'POST', { ev })).status, 200);
  assert.equal((await call(`${member}/api/slack-shared/event`, 'POST', { ev: { type: 'reaction_added' } })).status, 400);
  assert.deepEqual(got.events, [{ ts: '2.2', opts: { spawn: false } }]);
  assert.deepEqual(got.starts, ['2.2']);
  const r = await call(`${member}/api/slack/reply`, 'POST', { link: 'sl-5ab1e0', text: 'hi' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(got.replies, ['sl-5ab1e0']);
});
