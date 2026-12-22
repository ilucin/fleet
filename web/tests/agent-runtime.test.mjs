// The Productive agent runtime transport (lib/agent-runtime.mjs, lib/socketio.mjs) against a fake
// Productive on a local port (tests/fake-productive.mjs): the socket (handshake, wakes, ack, nack,
// status, reauth on token_expiring, a refused or revoked JWT), the fall back to the realtime HTTP
// fallback and to the api's long-poll and the way back; then the bridge on it end to end: a wake
// handed to a session is acked only once typed in, dedup, working status, idempotent replies, the
// device login.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRuntimeTransport } from '../lib/agent-runtime.mjs';
import { createProductiveChatBridge, createRuntimeApi, createRuntimeTokenStore } from '../lib/productive-chat.mjs';
import { encodePacket, parsePacket, socketUrl } from '../lib/socketio.mjs';
import { startFakeProductive, until } from './fake-productive.mjs';

let nextId = 1;
function wake({ chat = '7', type = 'dm', msg, body = 'hello', reason = 'direct', missed = null, id } = {}) {
  const n = nextId++;
  return {
    id: id ?? `1766000000000-${n}`,
    type: 'chat.message',
    version: 1,
    created_at: '2026-12-22T10:00:00Z',
    reason,
    chat: { id: chat, type, name: null, root_chat_id: chat, thread_of: null },
    message: { id: msg ?? String(9000 + n), body, created_at: '2026-12-22T10:00:00Z' },
    sender: { id: '12', name: 'Ana Horvat', agent: false },
    ...(missed ? { missed } : {}),
  };
}

const fast = (fn, ms) => setTimeout(fn, Math.min(ms, 15));

async function setup(t, { realtime = true, token = 'prt_valid_token_123456', now } = {}) {
  const fp = await startFakeProductive();
  const logs = [];
  let tok = token;
  const runtime = createRuntimeApi({ base: fp.base, token: async () => tok });
  const got = [];
  const tr = createRuntimeTransport({ runtime, realtime: realtime ? fp.base : null, log: (l) => logs.push(l), setTimer: fast, waitS: 1, ...(now ? { now } : {}) });
  tr.start({ client: () => ({ id: 'fleet-test01', name: 'Fleet', version: '0.1.0', host: 'workstation' }), onEvents: async (events, via) => got.push(...events.map((e) => `${via}:${e.id}`)) });
  t.after(async () => {
    await tr.stop();
    await fp.close();
  });
  return { fp, runtime, tr, got, logs, setToken: (v) => (tok = v) };
}

test('socket.io packets: encode and parse', () => {
  assert.equal(socketUrl('https://realtime.example.test'), 'wss://realtime.example.test/socket.io/?EIO=4&transport=websocket');
  assert.equal(socketUrl('http://127.0.0.1:4220/'), 'ws://127.0.0.1:4220/socket.io/?EIO=4&transport=websocket');
  assert.equal(encodePacket('0', '/agent-runtime', { token: 't', protocol: 1 }), '40/agent-runtime,{"token":"t","protocol":1}');
  assert.equal(encodePacket('2', '/agent-runtime', ['ack', { ids: ['1-0'] }], 3), '42/agent-runtime,3["ack",{"ids":["1-0"]}]');
  assert.equal(encodePacket('1', '/agent-runtime'), '41/agent-runtime,');
  assert.deepEqual(parsePacket('2/agent-runtime,["wake",{"id":"1-0"}]'), { type: '2', nsp: '/agent-runtime', id: null, data: ['wake', { id: '1-0' }] });
  assert.deepEqual(parsePacket('3/agent-runtime,12[{"ok":true}]'), { type: '3', nsp: '/agent-runtime', id: 12, data: [{ ok: true }] });
  assert.deepEqual(parsePacket('4/agent-runtime,{"message":"revoked","data":{"code":"revoked"}}').data.data, { code: 'revoked' });
  assert.deepEqual(parsePacket('0{"sid":"x"}'), { type: '0', nsp: '/', id: null, data: { sid: 'x' } });
  assert.equal(parsePacket('2/agent-runtime,[broken'), null);
});

test('socket: handshake with the JWT, protocol 1 and the client; wakes pushed; ack, nack and status over it', async (t) => {
  const s = await setup(t);
  await until(() => s.tr.view().connected, 3000, 'the socket');
  assert.deepEqual(s.fp.p.handshakes[0], { token: 'jwt-1', protocol: 1, client: { id: 'fleet-test01', name: 'Fleet', version: '0.1.0', host: 'workstation' } });
  assert.equal(s.tr.view().transport, 'socket');
  const e = wake();
  s.fp.wake(e);
  await until(() => s.got.length === 1, 3000, 'the wake');
  assert.deepEqual(s.got, [`socket:${e.id}`]);
  assert.equal(await s.tr.ack([e.id]), 1);
  assert.deepEqual(s.fp.p.ackedVia, [`socket:${e.id}`]);
  const e2 = wake();
  s.fp.wake(e2);
  await until(() => s.got.length === 2);
  assert.equal(await s.tr.nack(e2.id), true);
  assert.deepEqual(s.fp.p.nacked, [e2.id]);
  assert.equal(s.tr.status('7', 'thinking'), true);
  await until(() => s.fp.p.statuses.length === 1);
  assert.deepEqual(s.fp.p.statuses, ['7:thinking']);
  const r = await s.tr.requestApproval({ request_id: 'r1', chat_id: '7', summary: 'run the migration' });
  assert.equal(r.request_id, 'r1');
  assert.equal(s.fp.p.exchanges, 1, 'one exchange for the whole connection');
});

test('socket: token_expiring exchanges the runtime token again and hands the new JWT over with reauth, without reconnecting', async (t) => {
  const s = await setup(t);
  await until(() => s.tr.view().connected);
  s.fp.emitAll('token_expiring', { expires_at: new Date(Date.now() + 300_000).toISOString() });
  await until(() => s.fp.p.reauths.length === 1, 3000, 'the reauth');
  assert.deepEqual(s.fp.p.reauths, ['jwt-2']);
  assert.equal(s.fp.p.handshakes.length, 1, 'same socket');
  assert.equal(s.fp.p.exchanges, 2);
});

test('socket: a refused JWT is exchanged again once; a revoked runtime token stops and says so', async (t) => {
  const s = await setup(t);
  await until(() => s.tr.view().connected);
  // The server revokes: the socket is told, then dropped; the next exchange is refused.
  s.fp.p.validTokens.clear();
  s.fp.p.revokedJwts.add('jwt-1');
  s.fp.emitAll('revoked', { rtid: '77' });
  s.fp.disconnectAll();
  await until(() => /revoked|401/.test(s.tr.view().error ?? ''), 3000, 'the error');
  assert.equal(s.tr.view().connected, false);
  assert.ok(s.logs.some((l) => /revoked/.test(l)));
  // A new runtime token (a login): restart reconnects at once.
  s.fp.p.validTokens.add('prt_valid_token_123456');
  s.tr.restart();
  await until(() => s.tr.view().connected, 3000, 'the reconnect');
  assert.equal(s.fp.p.handshakes.at(-1).token, `jwt-${s.fp.p.exchanges}`);
});

test('fallback: the socket refused twice → the realtime HTTP fallback; it missing too → the api long-poll; acks follow', async (t) => {
  let clock = 1_000_000;
  const s = await setup(t, { now: () => clock });
  s.fp.p.refuseSockets = true;
  s.tr.restart();
  await until(() => s.tr.view().transport === 'http', 3000, 'the http fallback');
  const e = wake();
  s.fp.wake(e);
  await until(() => s.got.includes(`http:${e.id}`), 3000, 'the wake over http');
  await s.tr.ack([e.id]);
  assert.deepEqual(s.fp.p.ackedVia, [`http:${e.id}`]);
  // The realtime fallback goes away too: the api's long-poll, with the runtime token.
  s.fp.p.httpFallback = false;
  await until(() => s.tr.view().transport === 'api', 3000, 'the api long-poll');
  const e2 = wake();
  s.fp.wake(e2);
  await until(() => s.got.includes(`api:${e2.id}`), 3000, 'the wake over the api');
  await s.tr.ack([e2.id]);
  assert.deepEqual(s.fp.p.ackedVia.at(-1), `api:${e2.id}`);
  // Five minutes on, the socket is tried again, and it is back.
  s.fp.p.refuseSockets = false;
  clock += 5 * 60_000 + 1;
  await until(() => s.tr.view().connected, 3000, 'the socket again');
  assert.equal(s.tr.view().transport, 'socket');
});

test('fallback: unsupported_transport moves to the HTTP fallback at once', async (t) => {
  const s = await setup(t);
  await until(() => s.tr.view().connected);
  s.fp.p.socketCode = 'unsupported_transport';
  s.fp.disconnectAll();
  await until(() => s.tr.view().transport === 'http', 3000, 'the http fallback');
  assert.ok(s.logs.some((l) => /refused \(unsupported_transport\)/.test(l)));
});

test('no realtime configured: the api long-poll, as before', async (t) => {
  const s = await setup(t, { realtime: false });
  const e = wake();
  s.fp.wake(e);
  await until(() => s.got.includes(`api:${e.id}`), 3000, 'the wake');
  assert.equal(s.fp.p.handshakes.length, 0);
  assert.equal(s.tr.view().transport, 'api');
});

// --- the bridge on the real transport ---------------------------------------------------------

function bridgeOn(t, fp, { dir, token = 'prt_valid_token_123456', tokenFile = null, now = Date.now, gate = null } = {}) {
  const sessions = [];
  const sent = [];
  const store = createRuntimeTokenStore({
    file: tokenFile,
    loginFile: path.join(dir, 'productive-chat-token'),
    secret: async () => token,
    loginSecret: async () => {
      try {
        return fs.readFileSync(path.join(dir, 'productive-chat-token'), 'utf8').trim() || null;
      } catch {
        return null;
      }
    },
  });
  const runtime = createRuntimeApi({ base: fp.base, token: store.get });
  const transport = createRuntimeTransport({ runtime, realtime: fp.base, setTimer: fast, waitS: 1 });
  const bridge = createProductiveChatBridge({
    settings: { spawn: {} },
    self: 'workstation',
    version: '0.1.0',
    runtime,
    transport,
    saveToken: store.save,
    listSessions: async () => sessions.map((x) => ({ ...x })),
    send: async (sess, text) => {
      sent.push(text);
      const live = sessions.find((x) => x.session_id === sess.session_id);
      if (live) live.status = 'busy';
    },
    spawn: async (body) => {
      await gate;
      sessions.push({ session_id: 'aaaaaaaa-0000-0000-0000-000000000001', tmux_session: body.name, name: body.name, status: 'idle', handle: '%1' });
      return { name: body.name, tmuxSession: body.name };
    },
    file: path.join(dir, 'productive-chat-links.json'),
    tickMs: 60_000, // ticks by hand
    pause: async () => {},
    now,
  });
  t.after(() => bridge.stop());
  const tick = async () => {
    await bridge.tick();
    await bridge._settle();
  };
  return { bridge, sessions, sent, tick, runtime };
}

test('bridge: a socket wake is held until typed into its session, then acked; a redelivery is dropped; status and reply go out', async (t) => {
  const fp = await startFakeProductive();
  t.after(() => fp.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rt-'));
  let open;
  const b = bridgeOn(t, fp, { dir, gate: new Promise((r) => (open = r)) });
  b.bridge.start();
  await until(async () => (await b.bridge.status()).connected, 3000, 'the socket');
  const st0 = await b.bridge.status();
  assert.equal(st0.transport, 'socket');
  assert.match(st0.clientId, /^fleet-[0-9a-f]{12}$/);
  assert.equal(fp.p.handshakes[0].client.id, st0.clientId);
  const e = wake({ chat: '7', body: 'can you check the invoices?' });
  fp.wake(e);
  await until(async () => (await b.bridge.status()).links.length === 1, 3000, 'the connection');
  assert.deepEqual(fp.p.acked, [], 'not acked before it is handed off');
  // Redelivered (the lease ran out): dropped, still not acked.
  fp.p.queue.push(e);
  for (const c of fp.p.sockets) c.deliver();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await b.bridge.status()).links.length, 1);
  assert.deepEqual(fp.p.acked, []);
  open(); // the session starts, and its intro goes in
  await until(() => b.sent.length === 1, 3000, 'the intro');
  assert.match(b.sent[0], /can you check the invoices\?/);
  await until(() => fp.p.acked.includes(e.id), 3000, 'the ack');
  assert.deepEqual(fp.p.ackedVia, [`socket:${e.id}`]);
  await until(() => fp.p.statuses.includes('7:thinking'), 3000, 'the status');
  await until(() => b.sessions[0].status === 'busy');
  await b.tick(); // busy → working
  await until(() => fp.p.statuses.includes('7:working'));
  b.sessions[0].status = 'idle';
  await b.tick();
  await until(() => fp.p.statuses.includes('7:idle'));
  // Once handed off and acked, the same event again is acked again (its ack was lost), never typed in.
  fp.p.queue.push(e);
  for (const c of fp.p.sockets) c.deliver();
  await until(() => fp.p.acked.filter((x) => x === e.id).length === 2, 3000, 'the second ack');
  assert.equal(b.sent.length, 1);
  const r = await b.bridge.reply({ pane: '%1', body: 'On it.' });
  assert.equal(r.ok, true);
  assert.equal(fp.p.posted[0].body, 'On it.');
  assert.equal(fp.p.posted[0].chat_id, '7');
  assert.match(fp.p.posted[0].client_message_id, /^fleet-cl-/);
  assert.match(fp.p.posted[0].jwt, /^jwt-/);
});

test('bridge: a merged wake (missed) brings the messages it stands for into the prompt', async (t) => {
  const fp = await startFakeProductive();
  t.after(() => fp.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rt-'));
  let clock = Date.now();
  const b = bridgeOn(t, fp, { dir, now: () => clock });
  // The chat history the bridge reads (D5): three messages from 9101 on.
  const realGet = b.runtime.api;
  const reads = [];
  b.runtime.api = async (method, p, body) => {
    if (method === 'GET' && p.includes('filter%5Bid%5D%5Bgt%5D=')) {
      reads.push(p);
      return {
        data: [
          { id: '9101', attributes: { body: 'first missed', created_at: 'a' }, relationships: { sender: { data: { type: 'people', id: '12' } } } },
          { id: '9102', attributes: { body: 'second missed', created_at: 'b' }, relationships: { sender: { data: { type: 'people', id: '12' } } } },
          { id: '9103', attributes: { body: 'the latest', created_at: 'c' }, relationships: { sender: { data: { type: 'people', id: '12' } } } },
        ],
        included: [{ type: 'people', id: '12', attributes: { first_name: 'Ana', last_name: 'Horvat' } }],
      };
    }
    return realGet(method, p, body);
  };
  b.bridge.start();
  await until(async () => (await b.bridge.status()).connected);
  fp.wake(wake({ chat: '7', msg: '9100' }));
  await until(async () => (await b.bridge.status()).links.length === 1);
  await b.tick();
  await b.tick();
  b.sessions[0].status = 'idle';
  const merged = wake({ chat: '7', msg: '9103', body: 'the latest', missed: { count: 2, first_message_id: '9101' } });
  fp.wake(merged);
  await until(async () => (await b.bridge.status()).links[0].pending === 1);
  clock += 10_000; // past the gap after the intro
  await b.tick();
  assert.match(reads[0], /filter%5Bchat_id%5D=7&filter%5Bid%5D%5Bgt%5D=9100&sort=id/);
  const text = b.sent.at(-1);
  assert.match(text, /message 9101:\n {4}first missed\n- Ana Horvat \(person 12\) wrote \(b\), message 9102:\n {4}second missed\n- Ana Horvat \(person 12\) wrote to you \(2026-12-22T10:00:00Z\), message 9103:\n {4}the latest$/);
  await until(() => fp.p.acked.includes(merged.id));
});

test('device login: code shown, approved in Productive, token stored 0600 and used at once', async (t) => {
  const fp = await startFakeProductive();
  t.after(() => fp.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rt-'));
  // No token yet: the bridge cannot exchange.
  const b = bridgeOn(t, fp, { dir, token: null });
  fp.p.validTokens.clear();
  b.bridge.start();
  const v = await b.bridge.login({ agent: '123' });
  assert.deepEqual({ state: v.state, userCode: v.userCode, uri: v.verificationUriComplete }, { state: 'pending', userCode: 'WDJB-MJHT', uri: 'http://app.test/device?code=WDJB-MJHT' });
  assert.deepEqual(fp.p.device.client, { name: 'Fleet', version: '0.1.0', host: 'workstation' });
  assert.equal(fp.p.device.agentId, '123');
  // Asked again while pending: the same code, no second grant.
  assert.equal((await b.bridge.login()).userCode, 'WDJB-MJHT');
  fp.p.device.slowDown = 1;
  await until(() => fp.p.device.polls >= 2, 3000, 'polls'); // slow_down, then pending
  fp.p.device.state = 'approved';
  await b.bridge._login();
  const st = await b.bridge.status();
  assert.equal(st.deviceLogin.state, 'approved');
  assert.deepEqual(st.deviceLogin.agent, { id: '123', name: 'Fleet', organizationId: '456' });
  const file = path.join(dir, 'productive-chat-token');
  assert.equal(st.deviceLogin.storedIn, file);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'prt_from_device_login_0001');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(st).includes('dev-code-1'), 'the device code never shows');
  await until(async () => (await b.bridge.status()).connected, 3000, 'the socket with the new token');
});

test('device login: denied and expired end the login', async (t) => {
  const fp = await startFakeProductive();
  t.after(() => fp.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rt-'));
  const b = bridgeOn(t, fp, { dir });
  await b.bridge.login();
  fp.p.device.state = 'denied';
  await b.bridge._login();
  assert.equal((await b.bridge.status()).deviceLogin.state, 'denied');
  assert.equal(fs.existsSync(path.join(dir, 'productive-chat-token')), false);
  await assert.rejects(b.bridge.login({ agent: 'ana' }), /agent must be a Productive agent \(person\) id/);
});

test('token store: tokenFile wins; else the login file before the Keychain; a login writes where it reads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rt-'));
  const loginFile = path.join(dir, 'state', 'productive-chat-token');
  let login = null;
  const s = createRuntimeTokenStore({ loginFile, secret: async () => 'prt_from_keychain_000001', loginSecret: async () => login });
  assert.equal(await s.get(), 'prt_from_keychain_000001');
  assert.equal(await s.save('prt_logged_in_0000000001'), loginFile);
  assert.equal(fs.statSync(loginFile).mode & 0o777, 0o600);
  login = 'prt_logged_in_0000000001';
  assert.equal(await s.get(), 'prt_logged_in_0000000001');
  const tf = path.join(dir, 'token');
  const f = createRuntimeTokenStore({ file: tf, loginFile, secret: async () => 'prt_token_file_00000001', loginSecret: async () => login });
  assert.equal(await f.get(), 'prt_token_file_00000001');
  assert.equal(await f.save('prt_new_one_000000000001'), tf);
});
