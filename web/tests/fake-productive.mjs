// A fake Productive for the agent runtime tests, on one local port: the api's runtime endpoints
// (token exchange, device grant, its long-poll, chat messages) and the realtime service's
// `/agent-runtime` socket.io namespace (a minimal Engine.IO 4 / Socket.IO 5 server over a
// hand-rolled RFC 6455 websocket) and HTTP fallback. Behaviour is switched per test through `p`.
import crypto from 'node:crypto';
import http from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const NSP = '/agent-runtime';

function frame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return b;
  })()]);
  return Buffer.concat([head, payload]);
}

/** Parses masked client frames from `buf`; returns [frames, rest]. */
function parseFrames(buf) {
  const out = [];
  let i = 0;
  while (buf.length - i >= 2) {
    const op = buf[i] & 0x0f;
    let len = buf[i + 1] & 0x7f;
    let p = i + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    if (buf.length - p < 4 + len) break;
    const mask = buf.subarray(p, p + 4);
    const data = Buffer.from(buf.subarray(p + 4, p + 4 + len));
    for (let k = 0; k < data.length; k++) data[k] ^= mask[k % 4];
    out.push({ op, text: data.toString('utf8') });
    i = p + 4 + len;
  }
  return [out, buf.subarray(i)];
}

export async function startFakeProductive({ agent = { id: '123', name: 'Fleet', organization_id: '456', manager_id: '789', personal: true } } = {}) {
  const p = {
    agent,
    validTokens: new Set(['prt_valid_token_123456']),
    exchanges: 0,
    jwtTtlMs: 60 * 60_000,
    revokedJwts: new Set(),
    refuseSockets: false, // the upgrade answers 503
    socketCode: null, // a handshake refused with this code
    httpFallback: true, // the realtime fallback answers (else 404)
    apiEvents: true,
    queue: [], // events waiting (both the socket and the long-polls take from it)
    taken: new Map(), // id → event handed out, not acked
    acked: [],
    ackedVia: [],
    nacked: [],
    statuses: [],
    reauths: [],
    approvals: [],
    handshakes: [],
    posted: [],
    httpPolls: 0,
    apiPolls: 0,
    device: null, // { code, user, state: pending|approved|denied, polls, slowDown }
    sockets: new Set(),
    requests: [],
  };

  const jwtOk = (t) => typeof t === 'string' && t.startsWith('jwt-') && !p.revokedJwts.has(t);

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body == null ? '' : JSON.stringify(body));
  }
  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const t = Buffer.concat(chunks).toString('utf8');
    return t ? JSON.parse(t) : null;
  }
  function take(limit = 20) {
    const out = p.queue.splice(0, limit);
    for (const e of out) p.taken.set(e.id, e);
    return out;
  }
  function ack(ids, via) {
    const done = ids.filter((id) => p.taken.has(id) || !p.acked.includes(id));
    for (const id of ids) p.taken.delete(id);
    p.acked.push(...done);
    p.ackedVia.push(...done.map((id) => `${via}:${id}`));
    return done;
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
    p.requests.push(`${req.method} ${u.pathname}`);
    try {
      if (u.pathname === '/api/v2/agent_runtime/token') {
        if (!p.validTokens.has(auth)) return json(res, 401, { error: 'invalid_token', detail: 'Unknown or revoked runtime token' });
        p.exchanges++;
        return json(res, 201, { jwt: `jwt-${p.exchanges}`, expires_at: new Date(Date.now() + p.jwtTtlMs).toISOString(), agent: p.agent });
      }
      if (u.pathname === '/api/v2/agent_runtime/events') {
        if (!p.apiEvents) return json(res, 404, { error: 'not_found' });
        if (!p.validTokens.has(auth)) return json(res, 401, { error: 'invalid_token' });
        p.apiPolls++;
        const events = take();
        if (!events.length) await new Promise((r) => setTimeout(r, 30));
        return json(res, 200, { events });
      }
      if (u.pathname === '/api/v2/agent_runtime/events/ack') {
        const b = await readBody(req);
        return json(res, 200, { acked: ack(b.ids, 'api').length });
      }
      if (u.pathname === '/api/v2/agent_runtime/device') {
        const b = await readBody(req);
        p.device = { code: 'dev-code-1', user: 'WDJB-MJHT', state: 'pending', polls: 0, client: b.client, agentId: b.agent_id ?? null, slowDown: p.device?.slowDown ?? 0 };
        return json(res, 200, { device_code: p.device.code, user_code: p.device.user, verification_uri: 'http://app.test/device', verification_uri_complete: `http://app.test/device?code=${p.device.user}`, expires_in: 600, interval: 1 });
      }
      if (u.pathname === '/api/v2/agent_runtime/device/token') {
        const b = await readBody(req);
        const d = p.device;
        if (!d || b.device_code !== d.code) return json(res, 400, { error: 'invalid_grant' });
        d.polls++;
        if (d.slowDown > 0) {
          d.slowDown--;
          return json(res, 400, { error: 'slow_down' });
        }
        if (d.state === 'denied') return json(res, 400, { error: 'access_denied' });
        if (d.state !== 'approved') return json(res, 400, { error: 'authorization_pending' });
        if (d.issued) return json(res, 400, { error: 'invalid_grant' });
        d.issued = true;
        p.validTokens.add('prt_from_device_login_0001');
        return json(res, 200, { access_token: 'prt_from_device_login_0001', token_type: 'Bearer', runtime_token_id: '77', agent: { id: p.agent.id, name: p.agent.name, organization_id: p.agent.organization_id } });
      }
      if (u.pathname === '/api/v2/chat_messages' && req.method === 'POST') {
        const b = await readBody(req);
        p.posted.push({ jwt: req.headers['x-auth-token'], ...b.data.attributes });
        return json(res, 201, { data: { id: String(5000 + p.posted.length), type: 'chat_messages' } });
      }
      if (u.pathname === '/api/v2/chat_messages' && req.method === 'GET') return json(res, 200, { data: [] });
      if (u.pathname.startsWith('/api/v2/chat_conversations/')) return json(res, 200, null);
      // The realtime service's HTTP fallback.
      if (u.pathname === '/agent-runtime/events') {
        if (!p.httpFallback) return json(res, 404, { error: 'not_found' });
        if (!jwtOk(auth)) return json(res, 401, { error: p.revokedJwts.has(auth) ? 'revoked' : 'unauthorized' });
        p.httpPolls++;
        const events = take(Number(u.searchParams.get('limit')) || 20);
        if (!events.length) await new Promise((r) => setTimeout(r, 30));
        return json(res, 200, { events });
      }
      if (u.pathname === '/agent-runtime/events/ack') {
        if (!p.httpFallback) return json(res, 404, { error: 'not_found' });
        if (!jwtOk(auth)) return json(res, 401, { error: 'unauthorized' });
        const b = await readBody(req);
        const done = ack(b.ids, 'http');
        return json(res, 200, { acked: done.length, ids: done });
      }
      return json(res, 404, { error: 'not_found' });
    } catch (err) {
      return json(res, 500, { error: String(err) });
    }
  });

  server.on('upgrade', (req, sock) => {
    const u = new URL(req.url, 'http://x');
    if (p.refuseSockets || u.pathname !== '/socket.io/' || u.searchParams.get('EIO') !== '4') {
      sock.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = {
      auth: null,
      connected: false,
      send: (t) => sock.writable && sock.write(frame(t)),
      emit(event, data) {
        this.send(`42${NSP},${JSON.stringify([event, data])}`);
      },
      /** The server ends the namespace (like socket.disconnect(true)). */
      disconnect() {
        this.send(`41${NSP},`);
        sock.end();
      },
      drop() {
        sock.destroy();
      },
    };
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      let frames;
      [frames, buf] = parseFrames(Buffer.concat([buf, chunk]));
      for (const f of frames) {
        if (f.op === 0x8) {
          sock.end();
          continue;
        }
        if (f.op !== 0x1) continue;
        onText(f.text);
      }
    });
    sock.on('close', () => p.sockets.delete(conn));
    sock.on('error', () => {});
    conn.send(`0${JSON.stringify({ sid: 'eio-1', upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1e6 })}`);

    function deliver() {
      if (!conn.connected) return;
      for (const e of take()) conn.emit('wake', e);
    }
    conn.deliver = deliver;

    function onText(t) {
      if (t === '3') return; // pong
      if (!t.startsWith('4')) return;
      const body = t.slice(1);
      if (body.startsWith(`0${NSP},`)) {
        const auth = JSON.parse(body.slice(NSP.length + 2) || '{}');
        conn.auth = auth;
        p.handshakes.push(auth);
        const code = p.socketCode ?? (auth.protocol !== 1 ? 'unsupported_protocol' : !jwtOk(auth.token) ? (p.revokedJwts.has(auth.token) ? 'revoked' : 'unauthorized') : null);
        if (code) {
          conn.send(`44${NSP},${JSON.stringify({ message: code, data: { code, message: code } })}`);
          return;
        }
        conn.connected = true;
        p.sockets.add(conn);
        conn.send(`40${NSP},${JSON.stringify({ sid: `s-${p.handshakes.length}` })}`);
        setImmediate(deliver);
        return;
      }
      const m = new RegExp(`^2${NSP},(\\d*)(.*)$`).exec(body);
      if (!m) return;
      const [event, data] = JSON.parse(m[2]);
      let reply = { ok: true };
      if (event === 'ack') reply = { ok: true, acked: ack(data.ids, 'socket') };
      else if (event === 'nack') {
        p.nacked.push(data.id);
        const e = p.taken.get(data.id);
        if (e) {
          p.taken.delete(data.id);
          p.queue.unshift(e);
        }
        reply = { ok: true, pending: true };
      } else if (event === 'status') p.statuses.push(`${data.chat_id}:${data.state}`);
      else if (event === 'reauth') {
        p.reauths.push(data.token);
        if (!jwtOk(data.token)) reply = { ok: false, error: 'unauthorized', message: 'bad token' };
        else {
          conn.auth = { ...conn.auth, token: data.token };
          reply = { ok: true, expires_at: new Date(Date.now() + p.jwtTtlMs).toISOString() };
        }
      } else if (event === 'approval_request') {
        p.approvals.push(data);
        reply = { ok: true, request_id: data.request_id };
      }
      if (m[1] !== '') conn.send(`43${NSP},${m[1]}${JSON.stringify([reply])}`);
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    p,
    base,
    /** Queue a wake and ping the connected sockets (like XADD + PUBLISH). */
    wake(e) {
      p.queue.push(e);
      for (const c of p.sockets) c.deliver();
    },
    emitAll(event, data) {
      for (const c of p.sockets) c.emit(event, data);
    },
    disconnectAll() {
      for (const c of [...p.sockets]) c.disconnect();
    },
    async close() {
      for (const c of [...p.sockets]) c.drop();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Resolves once `fn()` is truthy (polling every 10 ms), else rejects after `ms`. */
export async function until(fn, ms = 3000, what = 'the condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
