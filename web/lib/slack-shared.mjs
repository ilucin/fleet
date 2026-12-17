// A shared Slack app (config `slack.shared`, plain/internal/core/slack-connections.plain § shared app):
// one app — one name in Slack — in front of several hosts (`members`). Every member runs a bridge
// for it next to its own (tokens SLACK_SHARED_BOT_TOKEN / SLACK_SHARED_APP_TOKEN, state
// `slack-shared-links.json`), and each opens a Socket Mode connection. Slack gives every event to
// one of the open connections, any one; the member that got it routes it:
//
//   1. It passes the event on to every other member, which deliver it to their own links only
//      (`handleEvent(ev, { spawn: false })`): a thread or channel a session follows gets it on
//      whichever host that session runs.
//   2. A mention of the app in a channel thread no member's link covers opens a new session on the
//      member that is least loaded now (`score`): Claude usage, CPU, memory pressure and working
//      sessions, read from every member (`/api/load`, `/api/hosts/<h>/usage`). That member's
//      bridge opens it (`mention`), on itself, linked to the thread through the shared app.
//
// Members never ask the router again for an event passed on to them, so an event is routed once.

export const SHARED_TOKEN_NAMES = Object.freeze({ bot: 'SLACK_SHARED_BOT_TOKEN', app: 'SLACK_SHARED_APP_TOKEN' });
export const SHARED_APP = 'shared';
export const DEFAULT_WEIGHTS = Object.freeze({ usage: 0.4, cpu: 0.2, memory: 0.2, busy: 0.2 });
/** Claude usage at or above these counts as no room on that host. */
export const USAGE_FULL = Object.freeze({ session: 95, weekly: 98 });
/** Load per core that counts as fully busy. */
export const CPU_FULL = 1.5;
/** Working sessions assumed when a host does not say its cap (`resources.maxBusy`). */
export const BUSY_DEFAULT_MAX = 8;
/** Added to a host whose load verdict is `hot`. */
export const HOT_PENALTY = 0.5;
/** Two hosts whose scores differ less than this are a tie (`prefer` decides, then the name). */
export const TIE = 0.05;
export const READ_CACHE_MS = 15000;

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const PRESSURE = { normal: 0, warn: 0.6, critical: 1 };

/** The binding Claude windows of a `fleet usage --json` read: `{ session, weekly }` in %, null when unknown. */
export function usagePercents(usage, now = Date.now()) {
  const limits = Array.isArray(usage?.limits) ? usage.limits : [];
  const live = limits.filter((l) => typeof l?.percent === 'number' && !(l.resets_at && Date.parse(l.resets_at) < now));
  const top = (group) => {
    const ps = live.filter((l) => l.group === group && !l.model).map((l) => l.percent);
    return ps.length ? Math.max(...ps) : null;
  };
  return { session: top('session'), weekly: top('weekly') };
}

/**
 * How loaded one host is: `{ host, reachable, eligible, score, parts, why }`; a lower score is a
 * better place for a new session. Not eligible: unreachable, load `critical`, or Claude usage at
 * USAGE_FULL. `read`: `{ load, usage, error }` — `load` the host's load verdict (lib/load.mjs) or
 * null, `usage` its `fleet usage` read or null.
 */
export function score(host, read, { weights = {}, now = Date.now() } = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  if (!read || read.error) return { host, reachable: false, eligible: false, score: Infinity, parts: null, why: [read?.error ?? 'no answer'] };
  const why = [];
  const load = read.load ?? null;
  const { session, weekly } = usagePercents(read.usage, now);
  const usage = clamp01(Math.max(session ?? 0, weekly ?? 0) / 100);
  const cpu = clamp01((load?.sample?.perCore ?? 0) / CPU_FULL);
  const sample = load?.sample ?? {};
  const memory = sample.pressure != null ? (PRESSURE[sample.pressure] ?? 0) : clamp01((sample.psi?.some ?? 0) / 50);
  const working = load?.working;
  const busy = working ? clamp01(working.count / (working.max || BUSY_DEFAULT_MAX)) : 0;
  let total = w.usage * usage + w.cpu * cpu + w.memory * memory + w.busy * busy;
  let eligible = true;
  if (load?.state === 'critical') {
    eligible = false;
    why.push('load critical');
  } else if (load?.state === 'hot') {
    total += HOT_PENALTY;
    why.push('load hot');
  }
  if (session != null && session >= USAGE_FULL.session) {
    eligible = false;
    why.push(`session ${session}%`);
  }
  if (weekly != null && weekly >= USAGE_FULL.weekly) {
    eligible = false;
    why.push(`weekly ${weekly}%`);
  }
  const round = (x) => Math.round(x * 1000) / 1000;
  return {
    host,
    reachable: true,
    eligible,
    score: round(total),
    parts: { usage: round(usage), cpu: round(cpu), memory: round(memory), busy: round(busy), session, weekly, working: working?.count ?? null },
    why,
  };
}

/**
 * Where a new session goes: the eligible host with the lowest score; within TIE of it, the
 * user's `prefer` host, then the first by name. None eligible: the reachable one with the lowest
 * score (it holds the mention until it has room). None reachable: `fallback`.
 */
export function pick(scores, { user = null, prefer = {}, fallback = null } = {}) {
  const byScore = (a, b) => a.score - b.score || a.host.localeCompare(b.host);
  const pool = scores.filter((s) => s.eligible).sort(byScore);
  const from = pool.length ? pool : scores.filter((s) => s.reachable).sort(byScore);
  if (!from.length) return { host: fallback, reason: 'no member answered' };
  const best = from[0];
  const tied = from.filter((s) => s.score - best.score < TIE);
  const preferred = user ? prefer[user] : null;
  const chosen = tied.find((s) => s.host === preferred) ?? best;
  const reason = !pool.length ? 'no member has room; least loaded' : chosen.host === preferred && tied.length > 1 ? 'tie, preferred' : 'least loaded';
  return { host: chosen.host, reason, score: chosen.score };
}

/** A message that may open a session: a mention of the app in a channel (not a DM). */
export function isChannelMention(ev, botId) {
  if (ev?.type !== 'message' || !botId || ev.bot_id || !ev.user || ['message_changed', 'message_deleted', 'bot_message'].includes(ev.subtype)) return false;
  if (ev.channel_type === 'im' || ev.channel_type === 'mpim' || String(ev.channel ?? '').startsWith('D')) return false;
  return String(ev.text ?? '').includes(`<@${botId}>`);
}

/**
 * The router of one member. `bridge`: this member's shared-app bridge (lib/slack.mjs);
 * `peer(host, { method, pathname, body })` → `{ status, body }` on another member's web server;
 * `readHost(host)` → `{ load, usage }` (throws when the host cannot be read).
 */
export function createSharedRouter({ self, members, bridge, peer, readHost, prefer = {}, weights = {}, log = () => {}, now = Date.now, cacheMs = READ_CACHE_MS }) {
  const others = members.filter((m) => m !== self);
  const cache = new Map(); // host → { at, read }
  let lastPick = null;

  async function readOne(host) {
    const hit = cache.get(host);
    if (hit && now() - hit.at < cacheMs) return hit.read;
    let read;
    try {
      read = await readHost(host);
    } catch (err) {
      read = { error: `unreachable: ${err?.message ?? err}` };
    }
    cache.set(host, { at: now(), read });
    return read;
  }

  async function scores() {
    return Promise.all(members.map(async (h) => score(h, await readOne(h), { weights, now: now() })));
  }

  async function coveredElsewhere(channel, threadTs) {
    const answers = await Promise.all(
      others.map((h) =>
        peer(h, { method: 'POST', pathname: '/api/slack-shared/covers', body: { channel, threadTs } })
          .then((r) => r.status === 200 && r.body?.covers === true)
          .catch(() => false),
      ),
    );
    return answers.some(Boolean);
  }

  /** An event from this member's Socket Mode connection. */
  async function onEvent(ev) {
    if (ev?.type !== 'message') return;
    for (const h of others) {
      peer(h, { method: 'POST', pathname: '/api/slack-shared/event', body: { ev } }).catch((err) => log(`[slack-shared] pass to ${h}: ${err?.message ?? err}`));
    }
    await bridge.handleEvent(ev, { spawn: false });
    // A mention, or a reply in a thread the app started (§slack.spawn-mention): both may open a session.
    if (!(isChannelMention(ev, await bridge.botId()) || (await bridge.opens?.(ev)))) return;
    const threadTs = ev.thread_ts ?? ev.ts;
    if ((await bridge.covers(ev.channel, threadTs)) || (await coveredElsewhere(ev.channel, threadTs))) return;
    const all = await scores();
    const chosen = pick(all, { user: ev.user, prefer, fallback: self });
    lastPick = { at: now(), channel: ev.channel, threadTs, user: ev.user, ...chosen, scores: all };
    log(`[slack-shared] ${String(ev.text ?? '').includes(`<@`) ? 'mention' : 'reply'} from ${ev.user} in ${ev.channel}/${threadTs} → ${chosen.host} (${chosen.reason}; ${all.map((s) => `${s.host} ${s.eligible ? s.score : 'no'}`).join(', ')})`);
    if (chosen.host === self) return bridge.mention(ev);
    try {
      const r = await peer(chosen.host, { method: 'POST', pathname: '/api/slack-shared/start', body: { ev } });
      if (r.status !== 200) throw new Error(r.body?.error ?? `HTTP ${r.status}`);
    } catch (err) {
      log(`[slack-shared] ${chosen.host} could not take it (${err?.message ?? err}): opening it here`);
      await bridge.mention(ev);
    }
  }

  return {
    onEvent,
    scores,
    async status() {
      return { self, members, prefer, weights: { ...DEFAULT_WEIGHTS, ...weights }, scores: await scores(), lastPick };
    },
  };
}
