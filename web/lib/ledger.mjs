// The inbox ledger: the persistent to-do list behind the Inbox (plain: internal/features/inbox).
//
// One SQLite file on the inbox host keeps every item, its evidence (the source facts behind it),
// every change (who, what, before → after, so any latest change can be undone) and the day's
// calendar. Rules create, reopen and close items from the sources' signals without a model; the
// steward (lib/inbox-steward.mjs) and the user change them through the item routes.
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const STATES = ['proposed', 'open', 'done', 'dropped', 'merged'];
export const HORIZONS = ['today', 'tomorrow', 'week', 'later'];
export const EFFORTS = ['quick', 'medium', 'deep'];
export const ACTORS = ['rule', 'steward', 'user', 'session'];
/** §inbox.item-defaults */
export const DEFAULT_MINUTES = { quick: 10, medium: 30, deep: 90 };
/** Evidence whose `live` the Inbox keeps itself (:TrackedEvidence:). */
export const TRACKED = new Set(['github', 'productive', 'session', 'slack']);
export const EVIDENCE_SOURCES = new Set([...TRACKED, 'email', 'calendar', 'meeting', 'user']);
/** The rule-close note of the last source to stop reporting an item (§inbox.rule-close). */
export const CLOSE_NOTES = {
  github: 'the pull request no longer waits on you',
  productive: 'the task left your open tasks',
  session: 'the session no longer waits',
  slackAnswered: 'you answered in the conversation',
  slackQuiet: 'the conversation went quiet',
};
const CLOSED_LIMIT = 50;
const DAY_MS = 24 * 3600 * 1000;
/** A spawned session gets this long to show up in the list before "gone" counts. */
export const SESSION_GRACE_MS = 3 * 60 * 1000;

export class LedgerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Local date `YYYY-MM-DD` of a time in ms. Pure. */
export function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight of a `YYYY-MM-DD` date, in ms. Pure. */
export function dayStart(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

const addDays = (date, n) => localDate(dayStart(date) + n * DAY_MS + 12 * 3600 * 1000);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && localDate(dayStart(v)) === v;

/** The horizon of a task due on `due`, seen on `today` (§inbox.rule-items). Pure. */
export function horizonForDue(due, today) {
  if (!due || due <= today) return 'today';
  if (due === addDays(today, 1)) return 'tomorrow';
  if (due <= addDays(today, 7)) return 'week';
  return 'later';
}

/**
 * §inbox.item-checks: the fields of a create or update body, checked → the clean values.
 * Throws LedgerError(400) with the field's message.
 */
export function checkFields(body, { create = false } = {}) {
  const out = {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LedgerError('the body must be a JSON object');
  if (create || body.title !== undefined) {
    const t = typeof body.title === 'string' ? body.title.trim() : '';
    if (!t || t.length > 200) throw new LedgerError('title must be 1–200 characters');
    out.title = t;
  }
  if (body.why !== undefined && body.why !== null) {
    if (typeof body.why !== 'string' || body.why.trim().length > 500) throw new LedgerError('why must be at most 500 characters');
    out.why = body.why.trim() || null;
  } else if (body.why === null) out.why = null;
  if (body.horizon !== undefined) {
    if (!HORIZONS.includes(body.horizon)) throw new LedgerError('horizon must be one of today, tomorrow, week, later');
    out.horizon = body.horizon;
  }
  if (body.effort !== undefined) {
    if (!EFFORTS.includes(body.effort)) throw new LedgerError('effort must be quick, medium or deep');
    out.effort = body.effort;
  }
  if (body.minutes !== undefined) {
    if (!Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > 480) throw new LedgerError('minutes must be a whole number 1–480');
    out.minutes = body.minutes;
  }
  if (body.due !== undefined) {
    if (body.due !== null && !isDate(body.due)) throw new LedgerError('due must be a date YYYY-MM-DD or null');
    out.due = body.due;
  }
  if (body.confidence !== undefined && body.confidence !== null) {
    if (typeof body.confidence !== 'number' || !(body.confidence >= 0 && body.confidence <= 1)) throw new LedgerError('confidence must be a number 0–1');
    out.confidence = body.confidence;
  }
  if (body.by !== undefined && body.by !== 'user' && body.by !== 'steward') throw new LedgerError('by must be user or steward');
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string' || body.note.trim().length > 300) throw new LedgerError('note must be at most 300 characters');
  }
  if (body.state !== undefined && !STATES.includes(body.state)) throw new LedgerError(`state must be one of ${STATES.join(', ')}`);
  if (body.evidence !== undefined) {
    if (!Array.isArray(body.evidence)) throw new LedgerError('evidence must be a list');
    out.evidence = body.evidence.map((e, i) => {
      if (!e || typeof e !== 'object' || !EVIDENCE_SOURCES.has(e.source)) throw new LedgerError(`evidence[${i}] needs a source (${[...EVIDENCE_SOURCES].join(', ')})`);
      let ref = typeof e.ref === 'string' && e.ref.trim() ? e.ref.trim() : null;
      // A Slack link names its conversation: its ref is the poller's, whatever was given (§inbox.slack-conversation).
      if (e.source === 'slack') ref = slackRefOfUrl(e.url) ?? ref;
      const title = typeof e.title === 'string' && e.title.trim() ? e.title.trim().slice(0, 200) : null;
      if (!ref && !title) throw new LedgerError(`evidence[${i}] needs a ref or a title`);
      const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
      return { ref, source: e.source, title, url: str(e.url, 2000), href: str(e.href, 500), from: str(e.from, 100), at: Number.isFinite(e.at) ? e.at : null };
    });
  }
  return out;
}

/**
 * §inbox.slack-conversation: a Slack message link → its conversation's ref, as the Slack poller keys it:
 * `slack:<channel>` for a DM (`D…`, its threads included), `slack:<channel>:<thread ts>` for a
 * thread reply, `slack:<channel>:<ts>` for a channel message. Anything else → null. Pure.
 */
export function slackRefOfUrl(url) {
  const m = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/([A-Z0-9]{9,})\/p(\d{10})(\d{6})(?:[?#](.*))?$/.exec(String(url ?? '').trim());
  if (!m) return null;
  const [, ch, sec, frac, q = ''] = m;
  if (ch.startsWith('D')) return `slack:${ch}`;
  const thread = /(?:^|&)thread_ts=(\d+\.\d+)/.exec(q)?.[1];
  return `slack:${ch}:${thread ?? `${sec}.${frac}`}`;
}

/** §inbox.states: the op for a state step, or null when the step is not allowed. Pure. */
export function stateOp(from, to) {
  if (from === 'proposed' && to === 'open') return 'accept';
  if ((from === 'proposed' || from === 'open') && to === 'dropped') return 'drop';
  if (from === 'open' && to === 'done') return 'close';
  if ((from === 'done' || from === 'dropped') && to === 'open') return 'reopen';
  return null;
}

/**
 * §inbox.plan: today's open `today` items laid into the free time of today's working hours.
 * items: in rank order, each `{ id, title, minutes }`; events: `[{ start, end, title }]` (ms).
 * Pure.
 */
export function dayPlan({ items, events = [], workHours, now, calendarAt = null }) {
  const date = localDate(now);
  const base = dayStart(date);
  const from = base + workHours[0] * 3600 * 1000;
  const to = base + workHours[1] * 3600 * 1000;
  const evs = events
    .filter((e) => e.end > from && e.start < to)
    .map((e) => ({ start: Math.max(e.start, from), end: Math.min(e.end, to), title: e.title }))
    .sort((a, b) => a.start - b.start);
  const blocks = evs.map((e) => ({ kind: 'event', start: e.start, end: e.end, title: e.title }));
  const overflow = [];
  let cursor = Math.max(now, from);
  for (const it of items) {
    const len = it.minutes * 60 * 1000;
    let s = cursor;
    let placed = false;
    while (s + len <= to) {
      const clash = evs.find((e) => s < e.end && s + len > e.start);
      if (!clash) {
        placed = true;
        break;
      }
      s = clash.end;
    }
    if (placed) {
      blocks.push({ kind: 'item', start: s, end: s + len, title: it.title, id: it.id });
      cursor = s + len;
    } else overflow.push(it.id);
  }
  blocks.sort((a, b) => a.start - b.start || (a.kind === 'event' ? -1 : 1));
  // Free time: today's working hours from the later of now and their start, minus the events.
  const start = Math.max(now, from);
  let busy = 0;
  let edge = start;
  for (const e of evs) {
    const s = Math.max(e.start, edge);
    if (e.end > s) {
      busy += e.end - s;
      edge = e.end;
    }
  }
  const freeMinutes = Math.max(0, Math.round((Math.max(0, to - start) - busy) / 60000));
  return {
    date,
    from,
    to,
    blocks,
    overflow,
    workMinutes: items.reduce((a, i) => a + i.minutes, 0),
    freeMinutes,
    calendarAt,
  };
}

const ITEM_FIELDS = ['state', 'title', 'why', 'horizon', 'rank', 'effort', 'minutes', 'due', 'confidence', 'session', 'waiting', 'closedAt', 'closedBy', 'closeNote', 'mergedInto'];
const COLS = { closedAt: 'closed_at', closedBy: 'closed_by', closeNote: 'close_note', mergedInto: 'merged_into', createdAt: 'created_at', updatedAt: 'updated_at', horizonDay: 'horizon_day' };
const col = (k) => COLS[k] ?? k;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * deps: file (the SQLite path; ':memory:' in tests), now.
 * Every write of an item and its change runs in one transaction.
 */
export function createLedger({ file, now = Date.now }) {
  if (file !== ':memory:') {
    mkdirSync(path.dirname(file), { recursive: true });
  }
  let db;
  try {
    db = new DatabaseSync(file);
    if (file !== ':memory:') chmodSync(file, 0o600);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, title TEXT NOT NULL, why TEXT,
        horizon TEXT NOT NULL, rank REAL NOT NULL, effort TEXT NOT NULL, minutes INTEGER NOT NULL, due TEXT,
        confidence REAL, session TEXT, waiting INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, close_note TEXT, merged_into INTEGER,
        horizon_day TEXT);
      CREATE TABLE IF NOT EXISTS evidence (
        item INTEGER NOT NULL, ref TEXT NOT NULL, source TEXT NOT NULL, title TEXT, url TEXT, href TEXT,
        from_ TEXT, at INTEGER, live INTEGER, pos INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (item, ref));
      CREATE INDEX IF NOT EXISTS evidence_ref ON evidence(ref);
      CREATE TABLE IF NOT EXISTS changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, item INTEGER NOT NULL, actor TEXT NOT NULL,
        op TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, note TEXT);
      CREATE INDEX IF NOT EXISTS changes_item ON changes(item, id);
      CREATE TABLE IF NOT EXISTS calendar (date TEXT PRIMARY KEY, at INTEGER NOT NULL, events TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
  } catch (err) {
    throw new LedgerError(`cannot open the inbox ledger ${file}: ${err.message}`, 500);
  }

  const q = {
    item: db.prepare('SELECT * FROM items WHERE id = ?'),
    evidence: db.prepare('SELECT * FROM evidence WHERE item = ? ORDER BY pos, rowid'),
    byRef: db.prepare('SELECT e.*, i.state AS item_state FROM evidence e JOIN items i ON i.id = e.item WHERE e.ref = ?'),
    bySource: db.prepare("SELECT e.* FROM evidence e JOIN items i ON i.id = e.item WHERE e.source = ? AND i.state IN ('open', 'proposed', 'done', 'dropped')"),
    latestChange: db.prepare('SELECT * FROM changes WHERE item = ? ORDER BY id DESC LIMIT 1'),
    change: db.prepare('SELECT * FROM changes WHERE id = ?'),
    insChange: db.prepare('INSERT INTO changes (at, item, actor, op, before, after, note) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    maxRank: db.prepare("SELECT MAX(rank) AS r FROM items WHERE horizon = ? AND state IN ('open', 'proposed')"),
    minRank: db.prepare("SELECT MIN(rank) AS r FROM items WHERE horizon = ? AND state IN ('open', 'proposed')"),
    meta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };

  const evRow = (e) => ({ ref: e.ref, source: e.source, title: e.title, url: e.url, href: e.href, from: e.from_, at: e.at, live: e.live == null ? null : Boolean(e.live) });

  function load(id) {
    const r = q.item.get(id);
    if (!r) return null;
    return {
      id: r.id,
      state: r.state,
      title: r.title,
      why: r.why,
      horizon: r.horizon,
      rank: r.rank,
      effort: r.effort,
      minutes: r.minutes,
      due: r.due,
      confidence: r.confidence,
      evidence: q.evidence.all(r.id).map(evRow),
      session: r.session ? JSON.parse(r.session) : null,
      waiting: Boolean(r.waiting),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      closedAt: r.closed_at,
      closedBy: r.closed_by,
      closeNote: r.close_note,
      mergedInto: r.merged_into,
      horizonDay: r.horizon_day,
    };
  }

  function mustLoad(id) {
    const it = load(id);
    if (!it) throw new LedgerError(`no inbox item #${id}`, 404);
    return it;
  }

  function tx(fn) {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function writeItem(it) {
    const sets = [...ITEM_FIELDS, 'updatedAt', 'horizonDay'].map((k) => `${col(k)} = ?`).join(', ');
    const vals = [...ITEM_FIELDS, 'updatedAt', 'horizonDay'].map((k) => {
      const v = it[k];
      if (k === 'session') return v ? JSON.stringify(v) : null;
      if (k === 'waiting') return v ? 1 : 0;
      return v ?? null;
    });
    db.prepare(`UPDATE items SET ${sets} WHERE id = ?`).run(...vals, it.id);
    db.prepare('DELETE FROM evidence WHERE item = ?').run(it.id);
    const ins = db.prepare('INSERT INTO evidence (item, ref, source, title, url, href, from_, at, live, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    it.evidence.forEach((e, i) => ins.run(it.id, e.ref, e.source, e.title ?? null, e.url ?? null, e.href ?? null, e.from ?? null, e.at ?? null, e.live == null ? null : e.live ? 1 : 0, i));
  }

  /** Before/after of the changed fields only (evidence as a list of refs + facts). */
  function diff(a, b) {
    const before = {};
    const after = {};
    for (const k of [...ITEM_FIELDS, 'evidence']) {
      if (k === 'rank') continue;
      const av = k === 'evidence' ? (a.evidence ?? []).map(({ live, ...e }) => e) : a[k];
      const bv = k === 'evidence' ? (b.evidence ?? []).map(({ live, ...e }) => e) : b[k];
      if (!same(av, bv)) {
        before[k] = a[k] ?? null;
        after[k] = b[k] ?? null;
      }
    }
    if (a.rank !== b.rank && a.horizon === b.horizon) {
      before.rank = a.rank;
      after.rank = b.rank;
    } else if (a.horizon !== b.horizon) {
      before.rank = a.rank;
      after.rank = b.rank;
    }
    return { before, after };
  }

  function record(itemId, actor, op, before, after, note = null) {
    const r = q.insChange.run(now(), itemId, actor, op, JSON.stringify(before), JSON.stringify(after), note ?? null);
    return Number(r.lastInsertRowid);
  }

  /** Change one item in a transaction: mutate a copy, write it, log the diff. → the item. */
  function change(id, actor, op, mutate, note = null) {
    return tx(() => {
      const a = mustLoad(id);
      const b = structuredClone(a);
      mutate(b);
      b.updatedAt = now();
      writeItem(b);
      const d = diff(a, b);
      record(id, actor, op, d.before, d.after, note);
      return load(id);
    });
  }

  const lastRank = (horizon) => (q.maxRank.get(horizon)?.r ?? 0) + 1;
  const firstRank = (horizon) => (q.minRank.get(horizon)?.r ?? 1) - 1;
  const today = () => localDate(now());

  function refOwner(ref, states = ['open', 'proposed']) {
    return q.byRef.all(ref).find((e) => states.includes(e.item_state)) ?? null;
  }

  function uniqueRef(source) {
    let n = Number(q.meta.get(`seq:${source}`)?.value ?? 0);
    let ref;
    do {
      n += 1;
      ref = `${source}:${n}`;
    } while (q.byRef.all(ref).length);
    q.setMeta.run(`seq:${source}`, String(n));
    return ref;
  }

  function withRefs(evidence, ownId = null) {
    return evidence.map((e) => {
      const ref = e.ref ?? uniqueRef(e.source);
      // A Slack conversation (one DM) may carry several asks: its ref may be on several items.
      const owner = e.source === 'slack' ? null : refOwner(ref);
      if (owner && owner.item !== ownId) throw new LedgerError(`${ref} is already on item #${owner.item}`, 409);
      return { ...e, ref, live: TRACKED.has(e.source) ? (e.live ?? true) : null };
    });
  }

  /** §inbox.create-route (+ §inbox.item-defaults). → the item. */
  function create(body, { actor = null } = {}) {
    const f = checkFields(body, { create: true });
    const by = actor ?? body.by ?? 'user';
    const state = body.state ?? 'open';
    if (state !== 'open' && state !== 'proposed') throw new LedgerError('state must be open or proposed');
    const effort = f.effort ?? 'medium';
    const horizon = f.horizon ?? 'today';
    return tx(() => {
      const evidence = withRefs(f.evidence ?? []);
      const t = now();
      const r = db
        .prepare('INSERT INTO items (state, title, why, horizon, rank, effort, minutes, due, confidence, created_at, updated_at, horizon_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(state, f.title, f.why ?? null, horizon, lastRank(horizon), effort, f.minutes ?? DEFAULT_MINUTES[effort], f.due ?? null, state === 'proposed' ? (f.confidence ?? null) : null, t, t, today());
      const id = Number(r.lastInsertRowid);
      const it = load(id);
      it.evidence = evidence;
      writeItem(it);
      const created = load(id);
      const { rank, horizonDay, createdAt, updatedAt, id: _id, ...after } = created;
      record(id, by, 'create', {}, after, body.note ?? null);
      return created;
    });
  }

  function applyState(b, to, actor, note) {
    b.state = to;
    if (to === 'done' || to === 'dropped') {
      b.closedAt = now();
      b.closedBy = actor;
      b.closeNote = note ?? null;
    } else if (to === 'open') {
      b.closedAt = null;
      b.closedBy = null;
      b.closeNote = null;
    }
  }

  /** §inbox.update-route + §inbox.states. */
  function update(id, body) {
    const f = checkFields(body);
    const actor = body.by ?? 'user';
    const note = typeof body.note === 'string' ? body.note.trim() || null : null;
    const cur = mustLoad(id);
    let op = 'update';
    if (body.state !== undefined && body.state !== cur.state) {
      op = stateOp(cur.state, body.state);
      if (!op) throw new LedgerError(`item #${id} is ${cur.state}; it cannot become ${body.state}`, 409);
    }
    const fieldsChange = Object.entries(f).some(([k, v]) => (k === 'evidence' ? v.length > 0 : !same(cur[k], v)));
    if (!fieldsChange && op === 'update') throw new LedgerError('nothing to change');
    return tx(() => {
      const added = f.evidence ? withRefs(f.evidence, id) : [];
      const a = mustLoad(id);
      const b = structuredClone(a);
      for (const k of ['title', 'why', 'effort', 'minutes', 'due', 'confidence']) if (k in f) b[k] = f[k];
      if ('horizon' in f && f.horizon !== a.horizon) {
        b.horizon = f.horizon;
        b.rank = lastRank(f.horizon);
        b.horizonDay = today();
      }
      for (const e of added) {
        const i = b.evidence.findIndex((x) => x.ref === e.ref);
        if (i >= 0) b.evidence[i] = { ...b.evidence[i], ...e };
        else b.evidence.push(e);
      }
      if (op !== 'update') applyState(b, body.state, actor, note);
      b.updatedAt = now();
      writeItem(b);
      const d = diff(a, b);
      record(id, actor, op, d.before, d.after, note);
      return load(id);
    });
  }

  /** §inbox.move-route */
  function move(id, { horizon, before = null, by = 'user' }) {
    if (!HORIZONS.includes(horizon)) throw new LedgerError('horizon must be one of today, tomorrow, week, later');
    if (by !== 'user' && by !== 'steward' && by !== 'session' && by !== 'rule') throw new LedgerError('by must be user or steward');
    const cur = mustLoad(id);
    let rank;
    if (before == null) rank = cur.horizon === horizon ? lastRank(horizon) : lastRank(horizon);
    else {
      const target = load(before);
      if (!target || target.horizon !== horizon || !['open', 'proposed'].includes(target.state) || target.id === id) throw new LedgerError(`before must be an item in ${horizon}`);
      const prev = db.prepare("SELECT MAX(rank) AS r FROM items WHERE horizon = ? AND state IN ('open', 'proposed') AND rank < ? AND id != ?").get(horizon, target.rank, id)?.r;
      rank = prev == null ? target.rank - 1 : (prev + target.rank) / 2;
    }
    return change(id, by, 'move', (b) => {
      if (b.horizon !== horizon) b.horizonDay = today();
      b.horizon = horizon;
      b.rank = rank;
    });
  }

  /** §inbox.merge-route */
  function merge(id, { into, by = 'user', note = null }) {
    const a0 = mustLoad(id);
    const into0 = Number.isInteger(into) ? load(into) : null;
    if (!into0 || into0.id === id || !['open', 'proposed'].includes(into0.state)) throw new LedgerError('into must be another open item');
    if (!['open', 'proposed'].includes(a0.state)) throw new LedgerError(`item #${id} is ${a0.state}; it cannot become merged`, 409);
    return tx(() => {
      const a = mustLoad(id);
      const b = mustLoad(into);
      const a2 = structuredClone(a);
      const b2 = structuredClone(b);
      for (const e of a.evidence) if (!b2.evidence.some((x) => x.ref === e.ref)) b2.evidence.push(e);
      a2.evidence = [];
      a2.state = 'merged';
      a2.mergedInto = b.id;
      a2.closedAt = now();
      a2.closedBy = by;
      a2.closeNote = note ?? `merged into #${b.id}`;
      a2.updatedAt = b2.updatedAt = now();
      writeItem(b2);
      writeItem(a2);
      const da = diff(a, a2);
      const db2 = diff(b, b2);
      record(a.id, by, 'merge', da.before, da.after, a2.closeNote);
      record(b.id, by, 'merge', { ...db2.before, mergedFrom: a.id }, { ...db2.after, mergedFrom: a.id }, `merged #${a.id} into it`);
      return load(b.id);
    });
  }

  /** §inbox.undo: give the item the `before` of its latest change. */
  function undo(changeId) {
    const c = Number.isInteger(changeId) ? q.change.get(changeId) : null;
    if (!c) throw new LedgerError(`no inbox change #${changeId}`, 404);
    const latest = q.latestChange.get(c.item);
    if (latest.id !== c.id) throw new LedgerError(`item #${c.item} changed since; undo #${latest.id} first`, 409);
    const before = JSON.parse(c.before);
    return tx(() => {
      const a = mustLoad(c.item);
      if (c.op === 'create') {
        const b = structuredClone(a);
        applyState(b, 'dropped', 'user', 'undone');
        b.updatedAt = now();
        writeItem(b);
        const d = diff(a, b);
        record(a.id, 'user', 'undo', d.before, d.after, `undo #${c.id}`);
        return { item: load(a.id), undone: c };
      }
      if (c.op === 'merge') {
        // Either side: the merged item gets its evidence back, the other loses it.
        const mergedId = a.state === 'merged' ? a.id : before.mergedFrom ?? null;
        const intoId = a.state === 'merged' ? a.mergedInto : a.id;
        const m = mergedId ? mustLoad(mergedId) : null;
        const t = mustLoad(intoId);
        const mc = m ? db.prepare("SELECT * FROM changes WHERE item = ? AND op = 'merge' ORDER BY id DESC LIMIT 1").get(m.id) : null;
        const mBefore = mc ? JSON.parse(mc.before) : {};
        const back = mBefore.evidence ?? [];
        const m2 = m ? { ...structuredClone(m), ...stripMeta(mBefore), evidence: back, mergedInto: null } : null;
        const t2 = structuredClone(t);
        const backRefs = new Set(back.map((e) => e.ref));
        t2.evidence = t2.evidence.filter((e) => !backRefs.has(e.ref));
        if (m2) {
          m2.updatedAt = now();
          writeItem(m2);
          const d = diff(m, m2);
          record(m.id, 'user', 'undo', d.before, d.after, `undo #${mc.id}`);
        }
        t2.updatedAt = now();
        writeItem(t2);
        const d2 = diff(t, t2);
        record(t.id, 'user', 'undo', d2.before, d2.after, `undo #${c.id}`);
        return { item: load(c.item), undone: c };
      }
      const b = { ...structuredClone(a), ...stripMeta(before) };
      if (Array.isArray(before.evidence)) b.evidence = withRefs(before.evidence.map((e) => ({ ...e })), a.id);
      b.updatedAt = now();
      writeItem(b);
      const d = diff(a, b);
      record(a.id, 'user', 'undo', d.before, d.after, `undo #${c.id}`);
      return { item: load(a.id), undone: c };
    });
  }

  function stripMeta(o) {
    const { mergedFrom, evidence, ...rest } = o;
    return rest;
  }

  /** §inbox.changes-route */
  function changes({ item = null, limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new LedgerError('limit must be a whole number 1–500');
    const rows = item == null ? db.prepare('SELECT * FROM changes ORDER BY id DESC LIMIT ?').all(limit) : db.prepare('SELECT * FROM changes WHERE item = ? ORDER BY id DESC LIMIT ?').all(item, limit);
    return rows.map((r) => ({ id: r.id, at: r.at, item: r.item, actor: r.actor, op: r.op, before: JSON.parse(r.before), after: JSON.parse(r.after), note: r.note }));
  }

  function latestChange(item) {
    const r = q.latestChange.get(item);
    return r ? { id: r.id, at: r.at, item: r.item, actor: r.actor, op: r.op, note: r.note } : null;
  }

  /** Open and proposed items, by horizon then rank. */
  function openItems() {
    const order = `CASE horizon WHEN 'today' THEN 0 WHEN 'tomorrow' THEN 1 WHEN 'week' THEN 2 ELSE 3 END`;
    return db.prepare(`SELECT id FROM items WHERE state IN ('open', 'proposed') ORDER BY ${order}, rank, id`).all().map((r) => load(r.id));
  }

  /** Closed, dropped or merged since the start of today, newest first. */
  function closedToday() {
    return db
      .prepare("SELECT id FROM items WHERE state IN ('done', 'dropped', 'merged') AND closed_at >= ? ORDER BY closed_at DESC, id DESC LIMIT ?")
      .all(dayStart(today()), CLOSED_LIMIT)
      .map((r) => ({ ...load(r.id), latestChange: latestChange(r.id) }));
  }

  /**
   * One source's signals after a pass or poll (§inbox.rule-items, §inbox.rule-reopen,
   * §inbox.evidence-live, §inbox.rule-close). `source`: github | productive | session | slack.
   * `slackNotes`: ref → 'answered' | 'quiet' for conversations that closed.
   * → { events: [{ kind: 'rule'|'gone', text }] } for the steward.
   */
  function applySignals(source, signals, { slackNotes = {} } = {}) {
    const events = [];
    const reported = new Map(signals.map((s) => [s.ref, s]));
    const label = (it) => `#${it.id} “${it.title}”`;
    tx(() => {
      // Live flags and facts of every evidence of this source.
      const wentDead = new Set();
      for (const e of q.bySource.all(source)) {
        const s = reported.get(e.ref);
        const live = Boolean(s);
        if (live) {
          db.prepare('UPDATE evidence SET live = 1, title = ?, url = ?, from_ = ?, at = ? WHERE item = ? AND ref = ?').run(s.title ?? e.title, s.url ?? e.url, s.from ?? e.from_, s.at ?? e.at, e.item, e.ref);
        } else {
          if (e.live !== 0) wentDead.add(e.item);
          db.prepare('UPDATE evidence SET live = 0 WHERE item = ? AND ref = ?').run(e.item, e.ref);
        }
      }
      // Dropped items forget a ref no longer reported.
      db.prepare("DELETE FROM evidence WHERE source = ? AND live = 0 AND item IN (SELECT id FROM items WHERE state = 'dropped')").run(source);
      // Rule items: create and reopen (not Slack: the steward decides those).
      if (source !== 'slack') {
        for (const s of signals) {
          const owners = q.byRef.all(s.ref);
          if (!owners.length) {
            const t = today();
            const due = s.meta?.due ?? null;
            const horizon = source === 'productive' ? horizonForDue(due, t) : 'today';
            const effort = s.effort ?? 'medium';
            const r = db
              .prepare('INSERT INTO items (state, title, why, horizon, rank, effort, minutes, due, created_at, updated_at, horizon_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run('open', String(s.title ?? s.ref).slice(0, 200), s.ask ?? null, horizon, lastRank(horizon), effort, DEFAULT_MINUTES[effort], source === 'productive' && isDate(due) ? due : null, now(), now(), t);
            const id = Number(r.lastInsertRowid);
            const it = load(id);
            it.evidence = [{ ref: s.ref, source: s.source, title: s.title ?? null, url: s.url ?? null, href: s.href ?? null, from: s.from ?? null, at: s.at ?? null, live: true }];
            writeItem(it);
            const created = load(id);
            const { rank, horizonDay, createdAt, updatedAt, id: _i, ...after } = created;
            record(id, 'rule', 'create', {}, after, null);
            events.push({ kind: 'rule', text: `Rule create ${label(created)}: ${s.ask ?? s.title ?? s.ref}` });
            continue;
          }
          for (const o of owners) {
            if (o.item_state !== 'done') continue;
            const it = load(o.item);
            if ((s.at ?? 0) > (it.closedAt ?? 0)) {
              const a = it;
              const b = structuredClone(a);
              applyState(b, 'open', 'rule', null);
              b.updatedAt = now();
              writeItem(b);
              const d = diff(a, b);
              const note = `new activity: ${s.ask ?? s.title ?? ''}`.slice(0, 300);
              record(a.id, 'rule', 'reopen', d.before, d.after, note);
              events.push({ kind: 'rule', text: `Rule reopen ${label(b)}: ${note}` });
            }
          }
        }
      }
      // Rule close of items whose evidence is all tracked and all dead.
      for (const id of wentDead) {
        const it = load(id);
        if (!it || !['open', 'proposed'].includes(it.state)) continue;
        const allTracked = it.evidence.length > 0 && it.evidence.every((e) => TRACKED.has(e.source));
        const anyLive = it.evidence.some((e) => e.live);
        if (anyLive) continue;
        if (!allTracked) {
          for (const e of it.evidence.filter((x) => x.source === source && x.live === false)) events.push({ kind: 'gone', text: `${e.ref} no longer reported on ${label(it)}` });
          continue;
        }
        if (it.session) continue; // its session decides (§inbox.item-session-state)
        const ref = it.evidence.find((e) => e.source === source)?.ref;
        const note = source === 'slack' ? (slackNotes[ref] === 'quiet' ? CLOSE_NOTES.slackQuiet : CLOSE_NOTES.slackAnswered) : CLOSE_NOTES[source];
        const b = structuredClone(it);
        applyState(b, it.state === 'proposed' ? 'dropped' : 'done', 'rule', note);
        b.updatedAt = now();
        writeItem(b);
        const d = diff(it, b);
        record(it.id, 'rule', it.state === 'proposed' ? 'drop' : 'close', d.before, d.after, note);
        events.push({ kind: 'rule', text: `Rule ${it.state === 'proposed' ? 'drop' : 'close'} ${label(it)}: ${note}` });
      }
    });
    return { events };
  }

  /** §inbox.new-day: on the first pass of a new local day. → true when it was a new day. */
  function newDay() {
    const t = today();
    const last = q.meta.get('day')?.value ?? null;
    if (last === t) return false;
    q.setMeta.run('day', t);
    if (last == null) return true;
    const moves = db.prepare("SELECT id FROM items WHERE state = 'open' AND horizon != 'today' AND ((horizon = 'tomorrow' AND (horizon_day IS NULL OR horizon_day < ?)) OR (due IS NOT NULL AND due <= ?)) ORDER BY rank").all(t, t);
    for (const { id } of moves) {
      change(id, 'rule', 'move', (b) => {
        b.horizon = 'today';
        b.rank = lastRank('today');
        b.horizonDay = t;
      }, 'new day');
    }
    return true;
  }

  /**
   * §inbox.item-session-state: items with a session follow it in the merged /api/fleet body.
   * → { linked: Set<'host/sessionId'>, events }.
   */
  function followSessions(fleetBody) {
    const events = [];
    const linked = new Set();
    const hosts = new Map((fleetBody?.hosts ?? []).map((h) => [h.name, h]));
    const rows = db.prepare("SELECT id FROM items WHERE session IS NOT NULL AND state IN ('open', 'proposed')").all();
    for (const { id } of rows) {
      const it = load(id);
      const s = it.session;
      const host = hosts.get(s.host);
      if (!host || host.ok === false) continue;
      const row = (host.sessions ?? []).find((r) => (s.id && r.session_id === s.id) || (r.tmux_session && r.tmux_session === s.tmuxSession));
      if (!row) {
        if (now() - (s.at ?? 0) < SESSION_GRACE_MS) continue;
        change(id, 'session', 'update', (b) => {
          b.session = null;
          b.waiting = false;
        }, 'the session ended without done');
        continue;
      }
      if (row.session_id) linked.add(`${s.host}/${row.session_id}`);
      if (!s.id && row.session_id && !String(row.session_id).startsWith('pid-')) {
        tx(() => {
          const cur = load(id);
          cur.session = { ...cur.session, id: row.session_id };
          writeItem(cur);
        });
      }
      if (row.done && row.status === 'idle') {
        const note = row.done.note || 'the session is done';
        change(id, 'session', 'close', (b) => applyState(b, 'done', 'session', note), note);
        events.push({ kind: 'rule', text: `Rule close #${it.id} “${it.title}”: ${note}` });
        continue;
      }
      const waiting = row.status === 'waiting';
      if (waiting && !it.waiting) {
        change(id, 'session', 'move', (b) => {
          b.waiting = true;
          b.horizon = 'today';
          b.rank = firstRank('today');
        }, 'the session waits on you');
      } else if (!waiting && it.waiting) {
        tx(() => {
          const cur = load(id);
          cur.waiting = false;
          writeItem(cur);
        });
      }
    }
    return { linked, events };
  }

  /** §inbox.item-spawn: the item a session is started for (open only). */
  function linkSession(id, { host, tmuxSession }) {
    const it = mustLoad(id);
    if (it.state !== 'open') throw new LedgerError(`item #${id} is ${it.state}; only an open item gets a session`, 409);
    return change(id, 'user', 'spawn', (b) => {
      b.session = { host, tmuxSession: tmuxSession ?? null, id: null, at: now() };
      b.waiting = false;
    });
  }

  /** §inbox.calendar-route */
  function setCalendar(body) {
    if (!body || !isDate(body.date)) throw new LedgerError('date must be a date YYYY-MM-DD');
    const events = Array.isArray(body.events) ? body.events : null;
    if (!events) throw new LedgerError('events must be a list');
    if (events.length > 50) throw new LedgerError('at most 50 events a day');
    const clean = events.map((e, i) => {
      if (!e || !Number.isFinite(e.start) || !Number.isFinite(e.end) || e.start >= e.end || typeof e.title !== 'string' || e.title.length > 200) {
        throw new LedgerError(`events[${i}] must be { start, end, title } with start before end`);
      }
      return { start: e.start, end: e.end, title: e.title };
    });
    db.prepare('INSERT INTO calendar (date, at, events) VALUES (?, ?, ?) ON CONFLICT(date) DO UPDATE SET at = excluded.at, events = excluded.events').run(body.date, now(), JSON.stringify(clean));
    db.prepare('DELETE FROM calendar WHERE date < ?').run(addDays(today(), -7));
  }

  function calendar(date = today()) {
    const r = db.prepare('SELECT * FROM calendar WHERE date = ?').get(date);
    return r ? { date: r.date, at: r.at, events: JSON.parse(r.events) } : null;
  }

  function plan(workHours) {
    const cal = calendar();
    const items = openItems().filter((i) => i.state === 'open' && i.horizon === 'today');
    return dayPlan({ items, events: cal?.events ?? [], workHours, now: now(), calendarAt: cal?.at ?? null });
  }

  return {
    get: (id) => load(id),
    create,
    update,
    move,
    merge,
    undo,
    changes,
    latestChange,
    openItems,
    closedToday,
    applySignals,
    newDay,
    followSessions,
    linkSession,
    setCalendar,
    calendar,
    plan,
    count: () => db.prepare("SELECT COUNT(*) AS n FROM items WHERE state IN ('open', 'proposed')").get().n,
    close: () => db.close(),
  };
}
