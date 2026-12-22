// Productive chat connections: the runtime API (token exchange, long-poll, ack, the public API as
// the agent), events → messages, and the bridge (a wake starts one connected session per chat with
// the conversation so far; later messages go in together once it is idle; duplicates and the
// agent's own messages never do; `spawn.from` and `spawn: false`; the reply posts as the agent; the
// thinking indicator follows the session; a blocked session says so once; sleep and wake) and the
// config. Productive and the sessions are fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig, productiveChatSpawn } from '../lib/config.mjs';
import { allowedToStart, blockedText, createProductiveChatBridge, createRuntimeApi, eventMessage, historyMessages, messagesPrompt, wakeReason } from '../lib/productive-chat.mjs';

const AGENT = { id: '123', name: 'Fleet', organization_id: '456', manager_id: '789', personal: true };
const SID = 'aaaaaaaa-0000-0000-0000-000000000001';

let nextEvent = 1;
function wakeEvent({ chat = '41', type = 'thread', msg, body = 'hello', sender = { id: '12', name: 'Ana Horvat', agent: false }, reason = 'mention', id } = {}) {
  const m = msg ?? String(900 + nextEvent);
  return {
    id: id ?? `1765130000000-${nextEvent++}`,
    type: 'chat.message',
    created_at: '2026-12-07T17:40:00Z',
    reason,
    chat: { id: chat, type, name: type === 'channel' ? 'general' : null, root_chat_id: type === 'thread' ? '40' : chat, thread_of: type === 'thread' ? { chat_id: '40', message_id: '900' } : null },
    message: { id: m, body, created_at: '2026-12-07T17:39:59Z' },
    sender,
  };
}

/** Productive's runtime side, as `runtime` (no HTTP): records posts, typing and history reads. */
function fakeRuntime() {
  const posted = [];
  const typing = [];
  const calls = [];
  let nextMsg = 5000;
  const history = new Map(); // chat id → JSON:API messages
  return {
    posted,
    typing,
    calls,
    history,
    runtime: {
      agent: async () => ({ id: AGENT.id, name: AGENT.name, organizationId: AGENT.organization_id }),
      events: async () => [],
      ack: async () => 0,
      async api(method, p, body) {
        calls.push(`${method} ${p}`);
        if (method === 'POST' && p === 'chat_messages') {
          const id = String(nextMsg++);
          posted.push({ id, ...body.data.attributes });
          return { data: { id, type: 'chat_messages' } };
        }
        const t = /^chat_conversations\/(\d+)\/typing\?state=(\w+)$/.exec(p);
        if (method === 'POST' && t) {
          typing.push(`${t[1]}:${t[2]}`);
          return null;
        }
        const h = /^chat_messages\?filter%5Bchat_id%5D=(\d+)/.exec(p);
        if (method === 'GET' && h) return history.get(h[1]) ?? { data: [] };
        throw Object.assign(new Error(`unexpected ${method} ${p}`), { status: 404 });
      },
    },
  };
}

/** The transport, as the bridge sees it: records acks and statuses; `socket` says whether status goes over it. */
function fakeTransport({ socket = false } = {}) {
  const acks = [];
  const nacks = [];
  const statuses = [];
  let failAcks = false;
  return {
    acks,
    nacks,
    statuses,
    failAcks: (v) => (failAcks = v),
    transport: {
      start() {},
      async stop() {},
      restart() {},
      async ack(ids) {
        if (failAcks) throw new Error('socket down');
        acks.push(...ids);
        return ids.length;
      },
      async nack(id) {
        nacks.push(id);
        return socket;
      },
      status(chatId, state) {
        if (!socket) return false;
        statuses.push(`${chatId}:${state}`);
        return true;
      },
      view: () => ({ transport: socket ? 'socket' : 'api', connected: socket ? true : null, lastPollAt: null, error: null }),
    },
  };
}

function setup({ spawnCfg = {}, keep = 0, socket = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pchat-'));
  const pr = fakeRuntime();
  let t = 1_000_000;
  const sessions = [];
  const asleep = [];
  const sent = [];
  const spawned = [];
  const restored = [];
  const slept = [];
  const settings = { spawn: spawnCfg };
  const tr = fakeTransport({ socket });
  const bridge = createProductiveChatBridge({
    settings,
    self: 'shed',
    runtime: pr.runtime,
    transport: tr.transport,
    listSessions: async () => sessions.map((s) => ({ ...s })),
    send: async (s, text) => {
      sent.push({ session: s.session_id, text });
      const live = sessions.find((x) => x.session_id === s.session_id);
      if (live) live.status = 'busy';
    },
    spawn: async (body) => {
      spawned.push(body);
      sessions.push({ session_id: SID, tmux_session: body.name, name: body.name, status: 'idle', handle: '%1' });
      return { name: body.name, tmuxSession: body.name };
    },
    sleep: async (id) => {
      slept.push(id);
      const i = sessions.findIndex((x) => x.session_id === id);
      if (i >= 0) asleep.push(...sessions.splice(i, 1));
    },
    restore: async (args) => {
      restored.push(args);
      const back = asleep.find((x) => x.session_id === args[0] && args.length === 1);
      if (!back) throw Object.assign(new Error('no match'), { exitCode: 3 });
      asleep.splice(asleep.indexOf(back), 1);
      back.status = 'idle';
      sessions.push(back);
      return { restored: [{ launched: [{ sessionId: back.session_id }] }] };
    },
    defaultKeep: () => keep,
    file: path.join(dir, 'productive-chat-links.json'),
    now: () => t,
  });
  const tick = async () => {
    await bridge.tick();
    await bridge._settle();
  };
  return { bridge, pr, tr, sessions, asleep, sent, spawned, restored, slept, settings, dir, tick, advance: (ms) => (t += ms), idle: () => sessions.forEach((s) => (s.status = 'idle')) };
}

test('eventMessage keeps a chat.message, nothing else', () => {
  const m = eventMessage(wakeEvent({ msg: '905', body: '@[Person:123:Fleet] can you…' }));
  assert.equal(m.messageId, '905');
  assert.equal(m.chat.id, '41');
  assert.equal(m.chat.type, 'thread');
  assert.deepEqual(m.chat.threadOf, { chatId: '40', messageId: '900' });
  assert.equal(m.reason, 'mention');
  assert.deepEqual(m.sender, { id: '12', name: 'Ana Horvat', agent: false });
  assert.equal(eventMessage({ id: 'x', type: 'chat.reaction' }), null);
  assert.equal(eventMessage({ id: 'x', type: 'chat.message', chat: {} }), null);
});

test('allowedToStart: empty or anyone lets anyone; else only the listed ids', () => {
  assert.equal(allowedToStart([], '12'), true);
  assert.equal(allowedToStart(['anyone'], '12'), true);
  assert.equal(allowedToStart(['12'], '12'), true);
  assert.equal(allowedToStart(['13'], '12'), false);
});

test('historyMessages reads JSON:API chat messages with their senders, oldest first', () => {
  const h = historyMessages({
    data: [
      { id: '902', type: 'chat_messages', attributes: { body: 'second', created_at: 'b' }, relationships: { sender: { data: { type: 'people', id: '123' } } } },
      { id: '901', type: 'chat_messages', attributes: { body: 'first', created_at: 'a' }, relationships: { sender: { data: { type: 'people', id: '12' } } } },
    ],
    included: [{ type: 'people', id: '12', attributes: { first_name: 'Ana', last_name: 'Horvat' } }],
  });
  assert.deepEqual(h.map((m) => [m.messageId, m.body, m.sender.id, m.sender.name]), [
    ['901', 'first', '12', 'Ana Horvat'],
    ['902', 'second', '123', null],
  ]);
});

test('a wake for an unfollowed chat starts one connected session; its intro has the conversation and the message', async () => {
  const s = setup({ spawnCfg: { dir: '~/work', model: 'opus', keep: 1440, task: 'Help with invoices', from: [] } });
  s.pr.history.set('41', {
    data: [
      { id: '880', attributes: { body: 'earlier words', created_at: 'x' }, relationships: { sender: { data: { type: 'people', id: '14' } } } },
      { id: '905', attributes: { body: 'can you look?', created_at: 'y' }, relationships: { sender: { data: { type: 'people', id: '12' } } } },
    ],
    included: [{ type: 'people', id: '14', attributes: { first_name: 'Bo' } }],
  });
  await s.bridge._take([wakeEvent({ msg: '905', body: '@[Person:123:Fleet] can you look?' })]);
  const st = await s.bridge.status();
  assert.equal(st.links.length, 1);
  assert.equal(st.links[0].starting, true);
  await s.tick();
  assert.deepEqual(s.spawned, [{ name: 'chat-41', dir: '~/work', model: 'opus', prompt: '' }]);
  await s.tick();
  assert.equal(s.sent.length, 1);
  const intro = s.sent[0].text;
  assert.match(intro, /^\[productive-chat cl-[0-9a-f]{6}\] This session is connected to a thread on message 900 of conversation 40 in Productive's chat \(chat 41\)\. You are the Productive agent Fleet \(person 123\)/);
  assert.match(intro, /fleet productive-chat reply/);
  assert.match(intro, /Never ask with AskUserQuestion/);
  assert.match(intro, /Your task here: Help with invoices/);
  assert.match(intro, /The conversation so far, oldest first:\n- Bo \(person 14\) wrote \(x\), message 880:\n {4}earlier words/);
  assert.doesNotMatch(intro, /message 905:/); // the waking message is shown once, as the request
  assert.match(intro, /Ana Horvat \(person 12\) mentioned you:\n {4}@\[Person:123:Fleet\] can you look\?\n\nDo what is asked/);
  const l = (await s.bridge.status()).links[0];
  assert.equal(l.session, SID);
  assert.equal(l.sessionName, 'chat-41');
  assert.equal(l.keep, 1440);
  assert.deepEqual(l.startedBy, { id: '12', name: 'Ana Horvat', at: '2026-12-07T17:39:59Z' });
  // Its work shows as thinking in the chat.
  assert.deepEqual(s.pr.typing, ['41:processing']);
});

test('messages for a followed chat wait while it works and go in together; duplicates and own messages never', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ msg: '901', reason: 'direct', type: 'dm', chat: '7' })]);
  await s.tick();
  await s.tick(); // the intro
  assert.equal(s.sent.length, 1);
  const again = wakeEvent({ msg: '902', chat: '7', type: 'dm', body: 'one', reason: 'direct' });
  await s.bridge._take([again, wakeEvent({ msg: '903', chat: '7', type: 'dm', body: 'two', reason: 'direct' })]);
  await s.bridge._take([again]); // delivered again (not acked in time): dropped
  await s.bridge._take([wakeEvent({ id: 'other-id', msg: '903', chat: '7', type: 'dm', body: 'two', reason: 'direct' })]); // same message, new event id
  await s.bridge._take([wakeEvent({ msg: '904', chat: '7', type: 'dm', sender: { id: '123', name: 'Fleet', agent: true } })]); // its own
  await s.tick();
  assert.equal(s.sent.length, 1, 'busy: nothing goes in');
  s.idle();
  s.advance(10_000);
  await s.tick();
  assert.equal(s.sent.length, 2);
  const text = s.sent[1].text;
  assert.match(text, /^\[productive-chat cl-[0-9a-f]{6}\] New in a direct conversation \(chat 7\); answer with `fleet productive-chat reply '…'`, or post nothing:/);
  assert.match(text, /- Ana Horvat \(person 12\) wrote to you \(2026-12-07T17:39:59Z\), message 902:\n {4}one\n- Ana Horvat \(person 12\) wrote to you \(2026-12-07T17:39:59Z\), message 903:\n {4}two$/);
  assert.equal((await s.bridge.status()).links[0].delivered, 2);
});

test('spawn.from limits who starts a session; spawn off starts none', async () => {
  const s = setup({ spawnCfg: { from: ['99'] } });
  await s.bridge._take([wakeEvent({ chat: '50', type: 'channel' })]);
  assert.equal((await s.bridge.status()).links.length, 0);
  await s.bridge._take([wakeEvent({ chat: '50', type: 'channel', sender: { id: '99', name: 'Iva' } })]);
  assert.equal((await s.bridge.status()).links.length, 1);
  const off = setup({ spawnCfg: null });
  await off.bridge._take([wakeEvent()]);
  assert.equal((await off.bridge.status()).links.length, 0);
});

test('reply posts into the connected chat as the agent; errors name what is wrong', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  const r = await s.bridge.reply({ pane: '%1', body: '  Done: @[Person:12:Ana Horvat]  ' });
  assert.equal(r.ok, true);
  assert.equal(r.chatId, '41');
  assert.equal(s.pr.posted.length, 1);
  const { client_message_id: cmid, ...posted } = s.pr.posted[0];
  assert.deepEqual(posted, { id: r.message, body: 'Done: @[Person:12:Ana Horvat]', chat_id: '41' });
  assert.match(cmid, /^fleet-cl-[0-9a-f]{6}-[0-9a-f]{16}$/); // idempotent on retry (D2)
  // The posted message, should it ever come back as an event, is not typed in.
  await s.bridge._take([wakeEvent({ chat: '41', msg: r.message, sender: { id: '55', name: 'x' } })]);
  assert.equal((await s.bridge.status()).links[0].pending, 0);
  await assert.rejects(s.bridge.reply({ pane: '%1', body: ' ' }), /body is required/);
  await assert.rejects(s.bridge.reply({ link: 'cl-000000', body: 'x' }), /no active connection cl-000000/);
  s.sessions.push({ session_id: 'bbbbbbbb-0000', handle: '%2', name: 'other', status: 'idle' });
  await assert.rejects(s.bridge.reply({ pane: '%2', body: 'x' }), /other is not connected to a Productive chat/);
  await assert.rejects(s.bridge.reply({ pane: '%1', body: 'x'.repeat(20001) }), /too long/);
});

test('the thinking indicator follows the session: processing while busy, idle once idle', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick(); // intro → processing
  await s.tick(); // still busy: no repeat yet
  assert.deepEqual(s.pr.typing, ['41:processing']);
  s.advance(21_000);
  await s.tick(); // still busy: said again
  s.idle();
  await s.tick();
  assert.deepEqual(s.pr.typing, ['41:processing', '41:processing', '41:idle']);
});

test('a session waiting on its owner says so in the chat once, after a while', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick();
  s.sessions[0].status = 'waiting';
  s.sessions[0].waiting_for = 'permission: `Bash`';
  await s.tick();
  assert.equal(s.pr.posted.length, 0);
  s.advance(31_000);
  await s.tick();
  await s.tick();
  assert.deepEqual(s.pr.posted.map((p) => p.body), [blockedText('permission: `Bash`')]);
  assert.match(s.pr.posted[0].body, /^Paused: I am waiting for my owner in the terminal \(permission: Bash\)/);
  assert.ok((await s.bridge.status()).links[0].blocked);
  s.idle();
  await s.tick();
  assert.equal((await s.bridge.status()).links[0].blocked, null);
});

test('an idle session sleeps after keep; the next message wakes it and goes in', async () => {
  const s = setup({ keep: 60 });
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick();
  s.idle();
  s.advance(61 * 60_000);
  await s.tick();
  assert.deepEqual(s.slept, [SID]);
  await s.tick();
  assert.equal((await s.bridge.status()).links[0].asleep, true);
  await s.bridge._take([wakeEvent({ chat: '41', body: 'are you there?' })]);
  await s.tick(); // restore
  assert.deepEqual(s.restored, [[SID]]);
  s.advance(10_000);
  await s.tick();
  assert.match(s.sent.at(-1).text, /are you there\?/);
});

test('a connection whose session cannot be restored is taken over by a new session with the history', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick();
  s.sessions.length = 0; // gone for good
  await s.tick();
  await s.bridge._take([wakeEvent({ chat: '41', body: 'hello again' })]);
  s.pr.history.set('41', { data: [] });
  await s.tick(); // try 1
  s.advance(61_000);
  await s.tick(); // try 2: restore fails, a new session takes over
  assert.equal(s.spawned.length, 2);
  await s.tick();
  const intro = s.sent.at(-1).text;
  assert.match(intro, /This is a new session taking over the connection/);
  s.idle();
  s.advance(10_000);
  await s.tick();
  assert.match(s.sent.at(-1).text, /hello again/);
});

test('disconnect ends a connection; a later wake starts a new one', async () => {
  const s = setup();
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick();
  const id = (await s.bridge.status()).links[0].id;
  const v = await s.bridge.unlink(id);
  assert.equal(v.endReason, 'unlinked');
  assert.equal(s.pr.typing.at(-1), '41:idle');
  assert.equal((await s.bridge.status()).ended[0].id, id);
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  assert.notEqual((await s.bridge.status()).links[0].id, id);
  const file = JSON.parse(fs.readFileSync(path.join(s.dir, 'productive-chat-links.json'), 'utf8'));
  assert.equal(file.links.length, 1);
  assert.ok(file.seen.length >= 2);
  assert.equal(fs.statSync(path.join(s.dir, 'productive-chat-links.json')).mode & 0o777, 0o600);
});

test('messagesPrompt keeps the newest that fit and says how many were left out', () => {
  const l = { id: 'cl-abcdef', chatId: '7', chatType: 'channel', chatName: 'general', me: { id: '123', name: 'Fleet' } };
  const msgs = Array.from({ length: 10 }, (_, i) => ({ messageId: String(i), body: 'x'.repeat(2000), reason: 'engaged', sender: { id: '12', name: 'Ana' } }));
  const p = messagesPrompt(l, msgs);
  assert.ok(p.length <= 7600, `${p.length}`);
  assert.match(p, /New in the conversation "general" \(chat 7\)/);
  assert.match(p, /- \(\d+ earlier left out\)/);
  assert.match(p, /message 9:/);
});

test('reasons: participating (and the old engaged), follows; an unknown one wakes like any', () => {
  assert.equal(wakeReason('engaged'), 'participating');
  assert.equal(wakeReason('participating'), 'participating');
  assert.equal(wakeReason('follows'), 'follows');
  assert.equal(wakeReason('task_assigned'), 'task_assigned');
  assert.equal(wakeReason(null), 'participating');
  assert.equal(wakeReason('<b>'), 'participating');
  const m = eventMessage({ ...wakeEvent({ reason: 'follows' }), missed: { count: 3, first_message_id: 870 } });
  assert.equal(m.reason, 'follows');
  assert.deepEqual(m.missed, { count: 3, firstId: '870' });
  const l = { id: 'cl-abcdef', chatId: '7', chatType: 'channel', chatName: 'general', me: { id: '123', name: 'Fleet' } };
  assert.match(messagesPrompt(l, [{ ...m, reason: 'brand_new' }]), /Ana Horvat \(person 12\) wrote \(/);
  // A merged wake whose messages could not be read says so.
  assert.match(messagesPrompt(l, [m]), /- \(3 earlier messages from message 870 on not shown here: they are in the chat\)\n- Ana Horvat/);
});

test('acks: a wake is acked once typed into its session, not when taken; dropped ones at once', async () => {
  const s = setup();
  const first = wakeEvent({ chat: '7', type: 'dm', reason: 'direct' });
  await s.bridge._take([first, { id: 'odd-1', type: 'chat.reaction' }, wakeEvent({ sender: { id: '123', name: 'Fleet', agent: true } })]);
  // The reaction and the agent's own message: dropped, acked now; the DM: held.
  assert.equal(s.tr.acks.length, 2);
  assert.ok(!s.tr.acks.includes(first.id));
  await s.tick(); // the session starts: still not typed in
  assert.ok(!s.tr.acks.includes(first.id));
  await s.tick(); // the intro goes in
  assert.ok(s.tr.acks.includes(first.id));
  // A wake while it works waits, unacked, and is acked with the delivery.
  const next = wakeEvent({ chat: '7', type: 'dm', reason: 'direct', body: 'and one more' });
  await s.bridge._take([next]);
  await s.bridge._take([next]); // redelivered meanwhile: dropped, still held
  assert.ok(!s.tr.acks.includes(next.id));
  s.idle();
  s.advance(10_000);
  await s.tick();
  assert.equal(s.sent.length, 2);
  assert.equal(s.tr.acks.filter((x) => x === next.id).length, 1);
  // Seen and handed off already: comes again (the ack was lost) → acked again, not typed in.
  await s.bridge._take([next]);
  assert.equal(s.tr.acks.filter((x) => x === next.id).length, 2);
  assert.equal(s.sent.length, 2);
});

test('acks: a failed ack is kept (in the state file) and sent again later', async () => {
  const s = setup();
  s.tr.failAcks(true);
  await s.bridge._take([{ id: 'odd-2', type: 'chat.reaction' }]);
  assert.deepEqual(s.tr.acks, []);
  assert.deepEqual(s.bridge._state().acks, ['odd-2']);
  assert.equal((await s.bridge.status()).acksWaiting, 1);
  s.tr.failAcks(false);
  await s.tick(); // too soon
  assert.deepEqual(s.tr.acks, []);
  s.advance(11_000);
  await s.tick();
  assert.deepEqual(s.tr.acks, ['odd-2']);
  assert.deepEqual(s.bridge._state().acks, []);
});

test('acks: disconnecting drops what waits and acks it; the same message under a new id is one message', async () => {
  const s = setup();
  const a = wakeEvent({ chat: '41', msg: '950' });
  await s.bridge._take([a]);
  const merged = wakeEvent({ chat: '41', msg: '950', id: 'merged-1' });
  await s.bridge._take([merged]);
  const st = s.bridge._state();
  assert.deepEqual(st.links[0].first.events, [a.id, 'merged-1']);
  await s.bridge.unlink(st.links[0].id);
  assert.deepEqual(s.tr.acks.slice().sort(), [a.id, 'merged-1'].sort());
});

test('working status goes over the socket when it is up: thinking, working, idle', async () => {
  const s = setup({ socket: true });
  await s.bridge._take([wakeEvent({ chat: '41' })]);
  await s.tick();
  await s.tick(); // intro → thinking
  await s.tick(); // busy → working
  s.idle();
  await s.tick();
  assert.deepEqual(s.tr.statuses, ['41:thinking', '41:working', '41:idle']);
  assert.deepEqual(s.pr.typing, [], 'no typing calls to the api');
  const st = await s.bridge.status();
  assert.equal(st.transport, 'socket');
  assert.equal(st.connected, true);
});

/** A fetch that answers like Productive's runtime endpoints. */
function fakeFetch() {
  const reqs = [];
  let exchanges = 0;
  let expireNext = false;
  const res = (status, body) => ({ ok: status < 300, status, text: async () => (body == null ? '' : JSON.stringify(body)) });
  const f = async (url, init) => {
    const u = new URL(url);
    reqs.push({ method: init.method, path: `${u.pathname}${u.search}`, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname === '/api/v2/agent_runtime/token') {
      if (init.headers.Authorization !== 'Bearer prt_valid_token_123456') return res(401, { error: 'invalid_token', detail: 'unknown token' });
      exchanges++;
      return res(201, { jwt: `jwt-${exchanges}`, expires_at: exchanges === 1 ? '2026-12-07T18:00:00Z' : '2026-12-07T19:00:00Z', agent: AGENT });
    }
    if (u.pathname === '/api/v2/agent_runtime/events') return res(200, { events: [wakeEvent({ id: 'e1' })] });
    if (u.pathname === '/api/v2/agent_runtime/events/ack') return res(200, { acked: JSON.parse(init.body).ids.length });
    if (u.pathname === '/api/v2/chat_messages') {
      if (expireNext) {
        expireNext = false;
        return res(401, { errors: [{ detail: 'expired' }] });
      }
      return res(201, { data: { id: '5000', type: 'chat_messages' } });
    }
    return res(404, { error: 'not_found' });
  };
  return { f, reqs, expire: () => (expireNext = true), exchanges: () => exchanges };
}

test('createRuntimeApi: bearer for the runtime endpoints, a JWT (renewed) for the public API', async () => {
  const ff = fakeFetch();
  let t = Date.parse('2026-12-07T17:00:00Z');
  const rt = createRuntimeApi({ base: 'http://localhost:3000/', token: async () => 'prt_valid_token_123456', fetchImpl: ff.f, now: () => t });
  const ev = await rt.events({ wait: 25, limit: 20 });
  assert.equal(ev[0].id, 'e1');
  assert.equal(ff.reqs[0].path, '/api/v2/agent_runtime/events?wait=25&limit=20');
  assert.equal(ff.reqs[0].headers.Authorization, 'Bearer prt_valid_token_123456');
  assert.equal(await rt.ack(['e1']), 1);
  assert.deepEqual(ff.reqs[1].body, { ids: ['e1'] });
  assert.deepEqual(await rt.agent(), { id: '123', name: 'Fleet', organizationId: '456', managerId: '789', personal: true });
  await rt.api('POST', 'chat_messages', { data: { type: 'chat_messages', attributes: { body: 'hi', chat_id: '41' } } });
  const post = ff.reqs.at(-1);
  assert.equal(post.headers['X-Auth-Token'], 'jwt-1');
  assert.equal(post.headers['X-Organization-Id'], '456');
  assert.equal(post.headers['Content-Type'], 'application/vnd.api+json');
  assert.equal(ff.exchanges(), 1);
  // Close to expires_at: exchanged again before the call.
  t = Date.parse('2026-12-07T17:56:00Z');
  await rt.api('POST', 'chat_messages', { data: {} });
  assert.equal(ff.exchanges(), 2);
  // A 401 from the public API: exchanged again, once, and retried.
  ff.expire();
  await rt.api('POST', 'chat_messages', { data: {} });
  assert.equal(ff.exchanges(), 3);
  assert.equal(ff.reqs.at(-1).headers['X-Auth-Token'], 'jwt-3');
  const bad = createRuntimeApi({ base: 'http://localhost:3000', token: async () => 'prt_wrong', fetchImpl: ff.f });
  await assert.rejects(bad.agent(), (err) => err.status === 401 && err.code === 'invalid_token' && /HTTP 401 invalid_token unknown token/.test(err.message));
  const none = createRuntimeApi({ token: async () => null, fetchImpl: ff.f });
  await assert.rejects(none.events(), /no Productive agent runtime token/);
});

test('config: productiveChat', () => {
  const base = { self: 'shed', hosts: { shed: {} } };
  const off = normalizeConfig(base, { env: {} });
  assert.equal(off.productiveChat.enabled, false);
  const c = normalizeConfig({ ...base, productiveChat: { host: 'shed', url: 'http://localhost:3000/', spawn: { dir: '~/work', keep: '1d', from: ['12'] } } }, { env: {} });
  assert.equal(c.productiveChat.enabled, true);
  assert.equal(c.productiveChat.url, 'http://localhost:3000');
  assert.equal(c.productiveChat.keychain, 'PRODUCTIVE_AGENT_RUNTIME_TOKEN');
  assert.equal(c.productiveChat.realtime, null, 'a non-default api: no realtime unless set');
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'shed' } }, { env: {} }).productiveChat.realtime, 'https://realtime.productive.io');
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'shed', realtime: false } }, { env: {} }).productiveChat.realtime, null);
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'shed', url: 'http://localhost:3000', realtime: 'http://localhost:4220/' } }, { env: {} }).productiveChat.realtime, 'http://localhost:4220');
  assert.throws(() => normalizeConfig({ ...base, productiveChat: { realtime: 'ws://x' } }, { env: {} }), /config.productiveChat.realtime must be an http\(s\) URL/);
  assert.deepEqual(c.productiveChat.spawn, { dir: '~/work', model: null, harness: null, task: null, keep: 1440, from: ['12'], max: null });
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'shed' } }, { env: { FLEET_WEB_PRODUCTIVE_CHAT: '0' } }).productiveChat.enabled, false);
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'other' } }, { env: {} }).productiveChat.enabled, false);
  assert.equal(normalizeConfig({ ...base, productiveChat: { host: 'shed', tokenFile: '/tmp/t' } }, { env: {} }).productiveChat.keychain, null);
  assert.deepEqual(productiveChatSpawn(undefined).from, []);
  assert.equal(productiveChatSpawn(false), null);
  assert.throws(() => productiveChatSpawn({ from: ['ana@example.com'] }), /config.productiveChat.spawn.from must be "anyone" or a list of Productive person ids/);
  assert.throws(() => productiveChatSpawn({ keep: '5m' }), /config.productiveChat.spawn.keep must be a duration/);
  assert.throws(() => normalizeConfig({ ...base, productiveChat: { url: 'ftp://x' } }, { env: {} }), /config.productiveChat.url must be an http\(s\) URL/);
  assert.throws(() => normalizeConfig({ ...base, productiveChat: [] }, { env: {} }), /config.productiveChat must be an object/);
});
