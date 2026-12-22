// A Socket.IO client for one namespace, on Node's built-in WebSocket: Engine.IO 4 over the
// websocket transport only, Socket.IO protocol 5 text packets (connect with auth, events, acks).
// The web server stays dependency-free, so this is the part of socket.io-client the Productive
// agent runtime socket needs and nothing more: no long-polling transport, no binary packets, no
// multiplexing, no reconnection (the caller reconnects, with its own back-off and fresh auth).
//
// const s = connectSocketIo({ url, namespace: '/agent-runtime', auth });
// s.on('connect' | 'connect_error' (err: { code, message }) | 'disconnect' (reason) | <event>, fn);
// s.emit(event, data) (no answer); await s.request(event, data) (the server's ack argument);
// s.close().
const EIO = { open: '0', close: '1', ping: '2', pong: '3', message: '4', noop: '6' };
const SIO = { connect: '0', disconnect: '1', event: '2', ack: '3', connectError: '4' };

export class SocketIoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/** The websocket URL of a Socket.IO server: `http(s)://host[/prefix]` → `ws(s)://host<path>?EIO=4&transport=websocket`. */
export function socketUrl(base, path = '/socket.io/') {
  const u = new URL(base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : u.protocol === 'http:' ? 'ws:' : u.protocol;
  u.pathname = path;
  u.search = '?EIO=4&transport=websocket';
  return u.toString();
}

/** One Socket.IO packet (the part after Engine.IO's `4`): `{ type, nsp, id, data }`; null when malformed. */
export function parsePacket(s) {
  const type = s[0];
  if (!/^[0-6]$/.test(type ?? '')) return null;
  let i = 1;
  if (type === '5' || type === '6') return null; // binary packets: never sent to this client
  let nsp = '/';
  if (s[i] === '/') {
    const end = s.indexOf(',', i);
    nsp = end < 0 ? s.slice(i) : s.slice(i, end);
    i = end < 0 ? s.length : end + 1;
  }
  let id = null;
  const digits = /^\d+/.exec(s.slice(i));
  if (digits) {
    id = Number(digits[0]);
    i += digits[0].length;
  }
  let data;
  if (i < s.length) {
    try {
      data = JSON.parse(s.slice(i));
    } catch {
      return null;
    }
  }
  return { type, nsp, id, data };
}

export function encodePacket(type, nsp, data, id = null) {
  const prefix = nsp && nsp !== '/' ? `${nsp},` : '';
  return `${EIO.message}${type}${prefix}${id ?? ''}${data === undefined ? '' : JSON.stringify(data)}`;
}

export function connectSocketIo({ url, path = '/socket.io/', namespace = '/', auth, WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 20_000, ackTimeoutMs = 15_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const handlers = new Map();
  const acks = new Map();
  let nextAck = 0;
  let connected = false;
  let closed = false;
  let sid = null;
  let heartbeat = null;
  let pingWindow = 45_000;
  const fire = (event, ...args) => {
    for (const fn of [...(handlers.get(event) ?? [])]) {
      try {
        fn(...args);
      } catch {
        /* a listener's own failure is its business */
      }
    }
  };
  const ws = new WebSocketImpl(socketUrl(url, path));
  const connectTimer = setTimer(() => fail(new SocketIoError('timeout', `no connection within ${Math.round(connectTimeoutMs / 1000)}s`)), connectTimeoutMs);
  connectTimer?.unref?.();

  function send(text) {
    try {
      ws.send(text);
      return true;
    } catch {
      return false;
    }
  }

  function alive() {
    clearTimer(heartbeat);
    heartbeat = setTimer(() => finish('ping timeout'), pingWindow);
    heartbeat?.unref?.();
  }

  // Before the namespace connected: a connect_error; after: a disconnect. Either way, once.
  function finish(reason, err = null) {
    if (closed) return;
    closed = true;
    clearTimer(connectTimer);
    clearTimer(heartbeat);
    for (const [, a] of acks) a.reject(new SocketIoError('disconnected', `the socket closed (${reason})`));
    acks.clear();
    try {
      ws.close();
    } catch {
      /* closing anyway */
    }
    if (connected) {
      connected = false;
      fire('disconnect', reason);
    } else fire('connect_error', err ?? new SocketIoError('transport', reason));
  }

  function fail(err) {
    finish(err.message, err);
  }

  function onPacket(p) {
    if (p.nsp !== namespace) return;
    if (p.type === SIO.connect) {
      connected = true;
      sid = p.data?.sid ?? null;
      clearTimer(connectTimer);
      fire('connect', sid);
    } else if (p.type === SIO.connectError) {
      // socket.io sends { message, data } for a middleware error, { message } for an unknown namespace.
      const code = p.data?.data?.code ?? (/invalid namespace/i.test(p.data?.message ?? '') ? 'invalid_namespace' : p.data?.message) ?? 'error';
      fail(new SocketIoError(String(code), p.data?.data?.message ?? p.data?.message ?? String(code)));
    } else if (p.type === SIO.disconnect) {
      finish('io server disconnect');
    } else if (p.type === SIO.event && Array.isArray(p.data) && typeof p.data[0] === 'string') {
      const [event, ...args] = p.data;
      if (p.id != null) args.push((...reply) => send(encodePacket(SIO.ack, namespace, reply, p.id)));
      fire(event, ...args);
    } else if (p.type === SIO.ack && p.id != null) {
      const a = acks.get(p.id);
      if (a) {
        acks.delete(p.id);
        a.resolve(Array.isArray(p.data) ? p.data[0] : p.data);
      }
    }
  }

  ws.addEventListener('message', (ev) => {
    const text = typeof ev.data === 'string' ? ev.data : String(ev.data);
    const kind = text[0];
    if (kind === EIO.open) {
      try {
        const o = JSON.parse(text.slice(1));
        pingWindow = (Number(o.pingInterval) || 25_000) + (Number(o.pingTimeout) || 20_000);
      } catch {
        /* defaults */
      }
      alive();
      send(encodePacket(SIO.connect, namespace, auth ?? undefined));
    } else if (kind === EIO.ping) {
      alive();
      send(EIO.pong);
    } else if (kind === EIO.message) {
      const p = parsePacket(text.slice(1));
      if (p) onPacket(p);
    } else if (kind === EIO.close) {
      finish('transport close');
    }
  });
  ws.addEventListener('close', () => finish('transport close'));
  ws.addEventListener('error', (ev) => fail(new SocketIoError('transport', ev?.message || ev?.error?.message || 'websocket error')));

  return {
    get connected() {
      return connected;
    },
    get id() {
      return sid;
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return this;
    },
    off(event, fn) {
      handlers.get(event)?.delete(fn);
      return this;
    },
    /** An event, no answer expected. False when it could not be sent. */
    emit(event, data) {
      if (!connected) return false;
      return send(encodePacket(SIO.event, namespace, [event, data]));
    },
    /** An event whose ack the server answers: resolves with the ack's first argument. */
    request(event, data, { timeoutMs = ackTimeoutMs } = {}) {
      if (!connected) return Promise.reject(new SocketIoError('disconnected', 'the socket is not connected'));
      const id = nextAck++;
      return new Promise((resolve, reject) => {
        const t = setTimer(() => {
          acks.delete(id);
          reject(new SocketIoError('timeout', `no answer to ${event} within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        t?.unref?.();
        acks.set(id, {
          resolve: (v) => {
            clearTimer(t);
            resolve(v);
          },
          reject: (e) => {
            clearTimer(t);
            reject(e);
          },
        });
        if (!send(encodePacket(SIO.event, namespace, [event, data], id))) {
          acks.delete(id);
          clearTimer(t);
          reject(new SocketIoError('disconnected', 'the socket is not connected'));
        }
      });
    },
    close() {
      if (connected) send(encodePacket(SIO.disconnect, namespace));
      finish('io client disconnect');
    },
  };
}
