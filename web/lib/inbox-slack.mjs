// The inbox's Slack source: a poller that reads Slack as the user (a user token, read-only) and
// decides what is answered without a model; conversations with new messages from other people go
// to the inbox steward (lib/inbox-steward.mjs), which decides whether they wait on the user.
//
// Every `slackMinutes`:
//   1. three searches since the last poll: `to:me` (DMs), `<@me>` (mentions), `from:me` (what the
//      user answered, and the threads they take part in)
//   2. every touched conversation, every open one and every thread the user posted in lately
//      (watched for TRACK_MS) is re-read: a DM's channel history, a channel message's thread
//   3. a conversation is closed when the newest message from a person is the user's, the user
//      reacted to it, or anyone marked it (or a thread's root) done with a check reaction — at
//      once, no model. A DM's top level includes the threads under its latest messages: a reply
//      there answers the DM
//   4. an open conversation whose newest message from someone else is new since it was last handed
//      to the steward is handed over again (root + last messages)
//
// Signals: the open conversations. Refs: `slack:<channel>:<root ts>` for a thread or a channel
// message, `slack:<channel>` for a DM's top level.

/** The Keychain item (or env var) with the user token (`xoxp-…`). */
export const SLACK_USER_TOKEN_NAME = 'FLEET_INBOX_SLACK_TOKEN';
/** Scopes the token needs (Settings → Inbox shows them when one is missing). */
export const SLACK_USER_SCOPES = ['search:read', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'im:read', 'mpim:read', 'users:read', 'reactions:read'];

const DAY_MS = 24 * 3600 * 1000;
/** The first poll (and one after a long gap) looks this far back. */
export const FIRST_LOOKBACK_MS = 7 * DAY_MS;
/** A poll starts this long before the previous one (search indexing lags a little). */
export const POLL_OVERLAP_MS = 10 * 60 * 1000;
/** A thread the user posted in is re-read this long after their last post there. */
export const TRACK_MS = 3 * DAY_MS;
/** At most this many watched threads (newest first), so a poll stays within Slack's rate limits. */
export const MAX_TRACKED = 40;
/** Messages per conversation in the model's digest, and characters per message. */
export const DIGEST_MESSAGES = 8;
export const DIGEST_CHARS = 500;
/** Messages from people handed to the steward per conversation (besides its root). */
export const STEWARD_MESSAGES = 5;
/** Reactions that mark a request done, from anyone. */
export const DONE_REACTIONS = ['white_check_mark', 'heavy_check_mark', 'ballot_box_with_check', 'done', 'check', 'checked'];
/** A DM's top level is read with the threads under this many of its latest threaded messages. */
export const DM_THREADS = 5;
/** A conversation nobody wrote in for this long drops off. */
export const STALE_MS = 14 * DAY_MS;

const tsMs = (ts) => Math.round(Number(ts) * 1000);

/** A message from a person (not a bot, a join, a topic change…). Pure. */
export function isHuman(m) {
  if (!m?.user || m.bot_id || m.bot_profile) return false;
  return !m.subtype || m.subtype === 'thread_broadcast' || m.subtype === 'file_share' || m.subtype === 'me_message';
}

/** `thread_ts` from a Slack permalink, or null. Pure. */
export function threadOfPermalink(permalink) {
  const m = /[?&]thread_ts=(\d+\.\d+)/.exec(String(permalink ?? ''));
  return m ? m[1] : null;
}

/** A search match → its conversation `{ key, channel, root, dm, label }`. Pure. */
export function conversationOf(match) {
  const ch = match?.channel ?? {};
  const dm = Boolean(ch.is_im || ch.is_mpim);
  const thread = threadOfPermalink(match.permalink) ?? (match.thread_ts && match.thread_ts !== match.ts ? match.thread_ts : null);
  const label = dm ? (ch.is_mpim ? 'group DM' : 'DM') : `#${ch.name ?? ch.id}`;
  // A thread in a DM is part of the DM: read with its top level (createSlackPoller's read).
  if (thread && dm) return { key: `slack:${ch.id}`, channel: ch.id, root: null, dm, label };
  if (thread) return { key: `slack:${ch.id}:${thread}`, channel: ch.id, root: thread, dm, label };
  if (dm) return { key: `slack:${ch.id}`, channel: ch.id, root: null, dm, label };
  return { key: `slack:${ch.id}:${match.ts}`, channel: ch.id, root: match.ts, dm, label };
}

/**
 * A conversation's messages (oldest first) → { open, lastOther, since } — open when the newest
 * message from a person is not the user's and the user has not reacted to it; `since` = the
 * messages after the user's last one. Pure.
 */
export function conversationState(messages, me, root = null) {
  const human = (messages ?? []).filter(isHuman);
  const last = human.at(-1);
  if (!last) return { open: false, reason: 'empty' };
  if (last.user === me) return { open: false, reason: 'answered' };
  if ((last.reactions ?? []).some((r) => (r.users ?? []).includes(me))) return { open: false, reason: 'reacted' };
  const done = (m) => (m?.reactions ?? []).some((r) => DONE_REACTIONS.includes(String(r.name).split('::')[0]) && (r.users?.length ?? r.count ?? 0) > 0);
  // Marked done (✅ and the like) by anyone: the newest message, its thread's root, or (in a DM) the
  // top-level message whose thread it is.
  const rootOf = last.thread_ts && last.thread_ts !== last.ts ? (messages ?? []).find((m) => m.ts === last.thread_ts) : null;
  if (done(last) || done(rootOf) || (root && done((messages ?? []).find((m) => m.ts === root)))) return { open: false, reason: 'done' };
  let mine = -1;
  for (let i = human.length - 1; i >= 0; i--) if (human[i].user === me) { mine = i; break; }
  return { open: true, lastOther: last, since: human.slice(mine + 1), answeredBefore: mine >= 0, human };
}

/** Message text for the model: user ids → names, the user → @me, links shortened, clipped. Pure. */
export function plainText(text, names, me, max = DIGEST_CHARS) {
  const t = String(text ?? '')
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => (id === me ? '@me' : `@${names[id] ?? id}`))
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, n) => `@${n ?? 'group'}`)
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** A message permalink built without an API call. Pure. */
export function permalink(base, channel, ts, root = null) {
  if (!base) return null;
  const p = `${base.replace(/\/$/, '')}/archives/${channel}/p${String(ts).replace('.', '')}`;
  return root && root !== ts ? `${p}?thread_ts=${root}&cid=${channel}` : p;
}

export const emptySlackState = () => ({ at: null, me: null, meName: null, base: null, names: {}, convs: {}, tracked: {}, told: {} });

/**
 * deps:
 *   api        lib/slack.mjs createSlackApi with the user token → (method, params) => body
 *   state      the persisted poller state (emptySlackState()), changed in place
 * → { poll(): Promise<{ signals, closed, fresh, fetched, errors }>, signals() }
 *   closed: ref → 'answered' | 'done' | 'quiet' for conversations that closed in this poll
 *   fresh:  conversations with messages from someone else new since they were last handed over,
 *           `{ ref, label, url, messages: [{ name, me, text }] }` (marked handed over)
 */
export function createSlackPoller({ api, state, now = Date.now, log = () => {}, concurrency = 4 }) {
  state.told ??= {};
  delete state.verdicts;
  async function whoAmI() {
    if (state.me && state.base) return;
    const a = await api('auth.test');
    state.me = a.user_id;
    state.base = String(a.url ?? '').replace(/\/$/, '') || null;
    state.meName = await nameOf(a.user_id);
  }

  async function nameOf(id) {
    if (!id) return '?';
    if (state.names[id]) return state.names[id];
    try {
      const u = (await api('users.info', { user: id })).user ?? {};
      state.names[id] = u.real_name || u.profile?.real_name || u.profile?.display_name || u.name || id;
    } catch {
      state.names[id] = id;
    }
    return state.names[id];
  }

  async function search(query) {
    const out = [];
    for (let page = 1; page <= 3; page++) {
      const r = await api('search.messages', { query, sort: 'timestamp', sort_dir: 'desc', count: 100, page });
      const m = r.messages ?? {};
      out.push(...(m.matches ?? []));
      if (page >= (m.paging?.pages ?? 1)) break;
    }
    return out;
  }

  /** A conversation's messages, oldest first. */
  async function read(c) {
    if (c.root) {
      const all = [];
      let cursor;
      for (let i = 0; i < 5; i++) {
        const r = await api('conversations.replies', { channel: c.channel, ts: c.root, limit: 200, ...(cursor ? { cursor } : {}) });
        all.push(...(r.messages ?? []));
        cursor = r.response_metadata?.next_cursor;
        if (!r.has_more || !cursor) break;
      }
      return all;
    }
    const r = await api('conversations.history', { channel: c.channel, limit: 30 });
    const top = [...(r.messages ?? [])].reverse();
    // The threads under the latest threaded messages: a reply there answers the DM.
    const threaded = top.filter((m) => m.reply_count > 0).slice(-DM_THREADS);
    const replies = [];
    for (const m of threaded) {
      const t = await api('conversations.replies', { channel: c.channel, ts: m.ts, limit: 200 });
      replies.push(...(t.messages ?? []).filter((x) => x.ts !== m.ts));
    }
    return [...top, ...replies].sort((a, b) => Number(a.ts) - Number(b.ts));
  }

  async function pool(list, fn) {
    const queue = [...list];
    const errors = [];
    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length) {
          const x = queue.shift();
          try {
            await fn(x);
          } catch (err) {
            errors.push(err);
          }
        }
      }),
    );
    return errors;
  }

  async function poll() {
    const started = now();
    await whoAmI();
    const me = state.me;
    const since = state.at && started - state.at < FIRST_LOOKBACK_MS ? state.at - POLL_OVERLAP_MS : started - FIRST_LOOKBACK_MS;
    // `after:` is a date, exclusive: from the day before, then filtered by time.
    const after = new Date(since - DAY_MS).toISOString().slice(0, 10);
    const [toMe, mentions, fromMe] = await Promise.all([search(`to:me after:${after}`), search(`<@${me}> after:${after}`), search(`from:me after:${after}`)]);
    const fresh = (m) => tsMs(m.ts) >= since;

    const touched = new Map();
    const touch = (c) => touched.set(c.key, { ...c, label: state.convs[c.key]?.label ?? c.label });
    for (const m of [...toMe, ...mentions].filter(fresh)) {
      if (m.user === me) continue;
      touch(conversationOf(m));
    }
    for (const m of fromMe.filter(fresh)) {
      const c = conversationOf(m);
      touch(c);
      const until = tsMs(m.ts) + TRACK_MS;
      if (!state.tracked[c.key] || state.tracked[c.key].until < until) state.tracked[c.key] = { ...c, until };
    }
    // Watched threads (newest first, capped) and every open conversation are read again.
    const tracked = Object.values(state.tracked).filter((t) => t.until > started).sort((a, b) => b.until - a.until).slice(0, MAX_TRACKED);
    state.tracked = Object.fromEntries(tracked.map((t) => [t.key, t]));
    for (const t of tracked) if (!touched.has(t.key)) touched.set(t.key, t);
    for (const c of Object.values(state.convs)) if (c.open && !touched.has(c.key)) touched.set(c.key, c);

    let fetched = 0;
    const closed = {};
    const errors = await pool([...touched.values()], async (c) => {
      const messages = await read(c);
      fetched++;
      const st = conversationState(messages, me, c.root);
      if (!st.open) {
        if (state.convs[c.key]) closed[c.key] = st.reason === 'done' ? 'done' : 'answered';
        delete state.convs[c.key];
        return;
      }
      const ids = new Set(st.human.slice(-DIGEST_MESSAGES).map((m) => m.user));
      if (c.root) ids.add(messages.find((m) => m.ts === c.root)?.user);
      for (const id of ids) await nameOf(id);
      if (c.dm && c.label === 'DM') c.label = `DM with ${state.names[st.lastOther.user] ?? st.lastOther.user}`;
      const rootMsg = c.root ? messages.find((m) => m.ts === c.root) : null;
      // The user's own replies stay in: without them an answered question looks open.
      const tail = st.human.slice(-DIGEST_MESSAGES);
      const digest = [...(rootMsg && !tail.includes(rootMsg) ? [rootMsg] : []), ...tail].map((m) => ({
        ...(rootMsg === m && !tail.includes(rootMsg) ? { root: true } : {}),
        at: tsMs(m.ts),
        who: m.user === me ? 'me' : (state.names[m.user] ?? m.user),
        text: plainText(m.text, state.names, me),
      }));
      state.convs[c.key] = {
        key: c.key,
        channel: c.channel,
        root: c.root,
        dm: c.dm,
        label: c.label,
        open: true,
        lastTs: st.lastOther.ts,
        from: state.names[st.lastOther.user] ?? st.lastOther.user,
        url: permalink(state.base, c.channel, st.lastOther.ts, c.root ?? (st.lastOther.thread_ts !== st.lastOther.ts ? st.lastOther.thread_ts : null)),
        answeredBefore: st.answeredBefore,
        digest,
      };
    });
    if (errors.length) log(`[inbox] slack: ${errors.length} conversation(s) not read: ${errors[0]?.message ?? errors[0]}`);

    // Stale conversations leave (closed ones already did).
    for (const [key, c] of Object.entries(state.convs)) {
      if (started - tsMs(c.lastTs) > STALE_MS) {
        delete state.convs[key];
        closed[key] = 'quiet';
      }
    }
    for (const key of Object.keys(state.told)) if (!state.convs[key]) delete state.told[key];

    // New messages from someone else since the last hand-over go to the steward.
    const handed = [];
    for (const c of Object.values(state.convs)) {
      if (state.told[c.key] === c.lastTs) continue;
      const root = c.root ? c.digest.find((m) => m.root) ?? null : null;
      const tail = c.digest.filter((m) => !m.root).slice(-STEWARD_MESSAGES);
      handed.push({ ref: c.key, label: c.label, url: c.url, messages: [...(root ? [root] : []), ...tail].map((m) => ({ name: m.who, me: m.who === 'me', text: m.text })) });
      state.told[c.key] = c.lastTs;
    }
    state.at = started;
    return { signals: signals(), closed, fresh: handed, fetched, errors: errors.length };
  }

  /** The open conversations → inbox signals (§inbox.slack-conversation). */
  function signals() {
    return Object.values(state.convs)
      .filter((c) => c.open)
      .map((c) => ({
        ref: c.key,
        source: 'slack',
        kind: 'message',
        effort: null,
        title: `${c.from} in ${c.label}`,
        ask: null,
        url: c.url,
        href: null,
        from: c.from,
        at: tsMs(c.lastTs),
        meta: { channel: c.label },
      }));
  }

  return { poll, signals };
}
