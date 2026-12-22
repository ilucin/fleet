// How the Productive chat bridge receives its agent's wakes (Productive's external agent runtime
// contract v1). Three ways, best first:
//
//   socket  the realtime service's socket.io namespace `/agent-runtime` (websocket only), auth
//           `{ token: <agent JWT>, protocol: 1, client: { id, name, version, host } }`: wakes are
//           pushed the moment they are queued; acks, nacks, reauth and working status go over it.
//   http    the realtime service's HTTP fallback, `GET <realtime>/agent-runtime/events?wait=25`
//           and `POST <realtime>/agent-runtime/events/ack`, `Authorization: Bearer <agent JWT>`.
//   api     the api's first endpoints, `GET <api>/api/v2/agent_runtime/events` and `…/ack`, with
//           the runtime token: what an install without a realtime URL (or a realtime without the
//           gateway) keeps using.
//
// The socket falls back to http after two failed connects in a row, or at once when the server
// refuses the transport or the protocol; http falls back to api after two failures that say the
// fallback is not there (404, 502, 503, no answer). Every 5 minutes away from the socket it is
// tried again. A refused credential exchanges the runtime token again, once; a second refusal
// waits 5 minutes (a revoked token does not come back).
//
// The JWT is exchanged again when the socket says `token_expiring`, and handed over with `reauth`
// without reconnecting. Delivery is at-least-once: the bridge deduplicates by event id and acks
// only once a wake is handed to a session.
import { connectSocketIo } from './socketio.mjs';

export const PROTOCOL = 1;
export const NAMESPACE = '/agent-runtime';
const WAIT_S = 25;
const LIMIT = 20;
const BACKOFF_MS = [1000, 2000, 5000, 15_000, 60_000];
const AUTH_BACKOFF_MS = 5 * 60_000;
const UPGRADE_MS = 5 * 60_000; // away from the socket, try it again this often
const BUSY_BACKOFF_MS = 60_000; // too_many_connections, 429
const SOCKET_TRIES = 2;
const HTTP_TRIES = 2;
const UNSUPPORTED = new Set(['unsupported_transport', 'unsupported_protocol', 'invalid_namespace']);
const AUTH = new Set(['unauthorized', 'revoked', 'invalid_token']);

/**
 * @param deps
 *   runtime    createRuntimeApi(…): jwt({ force }), reset(), events(…) / ack(…) (api), rtEvents(…) / rtAck(…) (realtime http)
 *   realtime   the realtime service's base URL (null: the api long-poll only)
 *   connect    connectSocketIo-like
 *   onSignal   (name, payload) for what the socket says besides wakes (approval_decision, credentials_changed, revoked)
 */
export function createRuntimeTransport({ runtime, realtime = null, connect = connectSocketIo, onSignal = () => {}, now = Date.now, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, waitS = WAIT_S, socketPath = '/socket.io/' }) {
  let mode = realtime ? 'socket' : 'api';
  let stopped = true;
  let loop = null;
  let sock = null;
  let connected = false;
  let client = null;
  let onEvents = async () => {};
  let chain = Promise.resolve();
  let failures = 0; // in a row, this mode
  let authFailures = 0;
  let upgradeAt = 0;
  let lastError = null;
  let lastPollAt = null;
  let connectedAt = null;
  let lastEventAt = null;
  let expiresAt = null;
  let interrupt = null; // ends the current wait, poll or socket early
  let pollAbort = null;
  const statusErrors = new Set();

  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimer(done, ms);
      t?.unref?.();
      function done() {
        clearTimer(t);
        if (interrupt === done) interrupt = null;
        resolve();
      }
      interrupt = done;
    });
  }

  /** Events reach the bridge one batch at a time, in order. */
  function hand(events, via) {
    lastEventAt = now();
    chain = chain.then(() => onEvents(events, via)).catch((err) => log(`[productive-chat] taking wakes failed: ${err?.message ?? err}`));
    return chain;
  }

  function fallBack(to, why) {
    if (mode === to) return;
    log(`[productive-chat] ${mode === 'socket' ? 'socket' : 'realtime fallback'}: ${why} — ${to === 'http' ? 'polling the realtime fallback' : 'polling the api'}, the socket is tried again in ${Math.round(UPGRADE_MS / 60_000)} min`);
    mode = to;
    failures = 0;
    authFailures = 0;
    if (!upgradeAt) upgradeAt = now() + UPGRADE_MS;
  }

  /** The wait after a failure (0: go on at once). Exchanges the runtime token again after a refused credential. */
  function afterFailure(err, kind) {
    lastError = err?.message ?? String(err);
    const code = err?.code ?? null;
    if (err?.status === 401 || err?.status === 403 || AUTH.has(code)) {
      runtime.reset();
      // The exchange itself refused: the runtime token is wrong or revoked, or the agent unavailable.
      if (err?.exchange) return AUTH_BACKOFF_MS;
      // A fresh JWT once; refused again, the service does not take this agent's JWTs (its keys):
      // the next way in, down to the api, which takes the runtime token itself.
      if (++authFailures === 1) return 0;
      if (kind === 'socket' || kind === 'http') {
        fallBack(kind === 'socket' ? 'http' : 'api', lastError);
        return 0;
      }
      return AUTH_BACKOFF_MS;
    }
    if (err?.status === 429 || code === 'too_many_connections') return BUSY_BACKOFF_MS;
    failures++;
    if (kind === 'socket' && (UNSUPPORTED.has(code) || failures >= SOCKET_TRIES)) {
      fallBack('http', UNSUPPORTED.has(code) ? `the server refused (${code})` : lastError);
      return 0;
    }
    const missing = err?.status == null || err.status === 404 || err.status === 502 || err.status === 503;
    if (kind === 'http' && missing && failures >= HTTP_TRIES) {
      fallBack('api', lastError);
      return 0;
    }
    return BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
  }

  function succeeded() {
    lastError = null;
    failures = 0;
    authFailures = 0;
  }

  async function reauth(s) {
    try {
      const fresh = await runtime.jwt({ force: true });
      const r = await s.request('reauth', { token: fresh.jwt });
      if (!r?.ok) throw Object.assign(new Error(`reauth refused: ${r?.error ?? 'no answer'}${r?.message ? ` ${r.message}` : ''}`), { code: r?.error });
      expiresAt = Date.parse(r.expires_at ?? '') || fresh.expiresAt;
      log(`[productive-chat] socket: token renewed (until ${new Date(expiresAt).toISOString()})`);
    } catch (err) {
      // The socket is dropped at the old token's expiry; the reconnect exchanges again.
      log(`[productive-chat] socket: reauth failed: ${err?.message ?? err}`);
    }
  }

  /** One socket, from connect to its end. Resolves with the wait before the next try. */
  async function runSocket() {
    let session;
    try {
      session = await runtime.jwt();
    } catch (err) {
      return afterFailure(Object.assign(err, { exchange: true }), 'exchange');
    }
    expiresAt = session.expiresAt;
    return new Promise((resolve) => {
      let opened = false;
      const s = connect({ url: realtime, path: socketPath, namespace: NAMESPACE, auth: { token: session.jwt, protocol: PROTOCOL, client: client() } });
      sock = s;
      const end = (wait) => {
        if (sock === s) sock = null;
        connected = false;
        if (interrupt === stop) interrupt = null;
        resolve(wait);
      };
      function stop() {
        s.close();
      }
      interrupt = stop;
      s.on('connect', () => {
        opened = true;
        connected = true;
        connectedAt = now();
        upgradeAt = 0;
        succeeded();
        log(`[productive-chat] socket: connected to ${realtime}${NAMESPACE}`);
      });
      s.on('connect_error', (err) => end(stopped ? 0 : afterFailure(err, 'socket')));
      s.on('disconnect', (reason) => {
        if (!stopped) log(`[productive-chat] socket: disconnected (${reason})`);
        // A drop after a good connection is not a failure of the socket: reconnect soon.
        end(stopped || !opened ? 0 : reason === 'io server disconnect' ? 1000 : BACKOFF_MS[0]);
      });
      s.on('wake', (e) => {
        if (e && typeof e === 'object') hand([e], 'socket');
      });
      s.on('token_expiring', () => reauth(s));
      s.on('revoked', (p) => {
        lastError = 'the runtime token was revoked';
        log(`[productive-chat] socket: the runtime token was revoked`);
        runtime.reset(); // the next exchange is refused, and waits AUTH_BACKOFF_MS
        onSignal('revoked', p);
      });
      s.on('approval_decision', (p) => onSignal('approval_decision', p));
      s.on('credentials_changed', (p) => onSignal('credentials_changed', p));
    });
  }

  /** One long-poll on the realtime fallback (http) or the api (api). Resolves with the wait before the next. */
  async function pollOnce(kind) {
    pollAbort = new AbortController();
    const signal = pollAbort.signal;
    interrupt = () => pollAbort?.abort();
    try {
      const events = kind === 'http' ? await runtime.rtEvents({ base: realtime, wait: waitS, limit: LIMIT, clientId: client().id, signal }) : await runtime.events({ wait: waitS, limit: LIMIT, signal });
      lastPollAt = now();
      succeeded();
      if (events.length) await hand(events, kind);
      return 0;
    } catch (err) {
      if (stopped || signal.aborted) return 0;
      return afterFailure(err, kind);
    } finally {
      pollAbort = null;
      interrupt = null;
    }
  }

  async function run() {
    while (!stopped) {
      if (mode !== 'socket' && realtime && upgradeAt && now() >= upgradeAt) {
        log('[productive-chat] trying the socket again');
        mode = 'socket';
        failures = 0;
        upgradeAt = now() + UPGRADE_MS; // kept until it connects: the next fall back waits the full interval
      }
      const wait = mode === 'socket' ? await runSocket() : await pollOnce(mode);
      if (wait && !stopped) await sleep(wait);
    }
  }

  async function postAck(ids) {
    if (sock?.connected) {
      const r = await sock.request('ack', { ids });
      if (!r?.ok) throw new Error(`ack refused: ${r?.error ?? 'no answer'}`);
      return r.acked?.length ?? ids.length;
    }
    if (realtime && mode !== 'api') {
      try {
        const r = await runtime.rtAck({ base: realtime, ids });
        return r?.acked ?? ids.length;
      } catch (err) {
        if (err?.status !== 404 && err?.status != null) throw err;
      }
    }
    return runtime.ack(ids);
  }

  return {
    /** Start receiving: `onEvents(events, via)` gets every batch; `client()` names this runtime. */
    start(opts) {
      if (!stopped) return;
      onEvents = opts.onEvents;
      client = opts.client;
      stopped = false;
      loop = run();
    },
    async stop() {
      stopped = true;
      interrupt?.();
      await loop;
      await chain;
    },
    /** Reconnect now, with a fresh exchange and no back-off (a new runtime token). */
    restart() {
      runtime.reset();
      failures = 0;
      authFailures = 0;
      lastError = null;
      if (realtime) {
        mode = 'socket';
        upgradeAt = 0;
      }
      interrupt?.();
    },
    /** Ack handed-off wakes, over the socket when it is up. */
    async ack(ids) {
      const list = [...new Set(ids.map(String))].filter(Boolean);
      for (let i = 0; i < list.length; i += 100) await postAck(list.slice(i, i + 100));
      return list.length;
    },
    /** Leave a wake pending for redelivery (the socket only; elsewhere its lease simply runs out). */
    async nack(id) {
      if (!sock?.connected) return false;
      const r = await sock.request('nack', { id: String(id) });
      return Boolean(r?.ok);
    },
    /** Working status in the chat (D3), over the socket only: false when it is not up. */
    status(chatId, state, text = null) {
      if (!sock?.connected) return false;
      const s = sock;
      s.request('status', { chat_id: String(chatId), state, ...(text ? { text } : {}) }).then(
        (r) => {
          if (r?.ok === false && !statusErrors.has(r.error)) {
            statusErrors.add(r.error);
            log(`[productive-chat] status refused: ${r.error}${r.message ? ` ${r.message}` : ''}`);
          }
        },
        () => {},
      );
      return true;
    },
    /** Ask the agent's owner to approve something (D6), over the socket only. */
    async requestApproval(body) {
      if (!sock?.connected) throw new Error('approvals need the socket, which is not connected');
      const r = await sock.request('approval_request', body);
      if (!r?.ok) throw Object.assign(new Error(`approval request refused: ${r?.error ?? 'no answer'}`), { code: r?.error });
      return r;
    },
    view() {
      return {
        transport: mode,
        connected: mode === 'socket' ? connected : null,
        connectedAt: connected ? connectedAt : null,
        realtime,
        lastPollAt,
        lastEventAt,
        expiresAt,
        error: lastError,
      };
    },
  };
}
