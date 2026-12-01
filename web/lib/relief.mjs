// Load relief (docs/architecture.md → Host load → Relief): while this host is `critical`, the web
// server deactivates sessions (`fleet sleep`: the agent ends, the session stays resumable from
// Inactive) until it recovers, so a shed that runs out of memory comes back by itself instead of
// freezing. Idle sessions go first, heaviest first; a busy one only once the host has been
// critical for `reliefBusySeconds` and no idle one is left. Never: the voice operator, a resident
// bot's session, a stack's lead, a session waiting on you, one without a session id.
//
// Restore (docs/architecture.md → Host load → Restore): what relief deactivated is kept in
// `<fleet state>/relief.json` (a restart keeps it). Once the host is `ok` again, the ones with an
// active connection (a Slack, GitHub or Productive link: someone may be waiting on them) are
// restored, one per round, oldest first, while it stays ok; the others stay in Inactive.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** At most one round per this long: a slept session's memory shows up in the next samples. */
export const RELIEF_EVERY_MS = 30 * 1000;
/** At most this many sessions per round (memory: as many as it takes to get back to `hot`). */
export const RELIEF_MAX_PER_ROUND = 5;
/** Kept for the UI and the owner's DM. */
const KEEP = 20;
export const RECENT_MS = 60 * 60 * 1000;
/** What relief deactivated is restored for this long at most (older: left in Inactive). */
export const SLEPT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** A restore that fails (not "under heavy load", not "not dormant") is tried this many times. */
const RESTORE_TRIES = 3;

/** Is the critical verdict about memory (sleeping idle sessions helps) or only CPU (it does not)? */
export function memoryBound(sample, s) {
  if (!sample) return false;
  if (sample.pressure === 'critical') return true;
  if (sample.freePct != null && sample.freePct < (s.memory?.critical ?? 5)) return true;
  if (sample.psi?.full != null && sample.psi.full >= (s.psi?.critical ?? 10)) return true;
  return false;
}

/**
 * Which sessions to deactivate this round. Pure.
 *   verdict    the monitor's current() (state, since, level, sample, override)
 *   sessions   this host's rows (`list --json`)
 *   use        lib/load.mjs#processUse(...).sessions — rssMb / cpu per session id
 *   protect    (row) → true for a session never to touch
 *   totalMb    this machine's memory
 * → { pick: [{ id, name, status, rssMb, cpu, session }], why } (pick empty: nothing to do / nothing left)
 */
export function planRelief({ verdict, settings: s, sessions = [], use = [], protect = () => false, totalMb = 0, now = Date.now() }) {
  if (!s?.enabled || !s.relief) return { pick: [], why: 'off' };
  if (!verdict || verdict.override || verdict.state !== 'critical' || verdict.level !== 'critical') return { pick: [], why: 'not critical' };
  const byId = new Map(use.map((u) => [u.id, u]));
  const rows = sessions
    .filter((r) => typeof r?.session_id === 'string' && !r.session_id.startsWith('pid-') && !protect(r))
    .map((r) => ({ id: r.session_id, name: r.name || r.title || r.tmux_session || r.session_id, status: r.status, rssMb: byId.get(r.session_id)?.rssMb ?? 0, cpu: byId.get(r.session_id)?.cpu ?? 0, session: r }));
  const memory = memoryBound(verdict.sample, s);
  if (memory) {
    const idle = rows.filter((r) => r.status === 'idle').sort((a, b) => b.rssMb - a.rssMb);
    if (idle.length) {
      // Enough to get free memory back above the `hot` line (one at least, a few at most).
      const free = verdict.sample?.freePct;
      const needMb = free != null && totalMb > 0 ? ((s.memory.hot - free) / 100) * totalMb : 0;
      const pick = [];
      let freed = 0;
      for (const r of idle) {
        if (pick.length >= RELIEF_MAX_PER_ROUND || (pick.length && freed >= needMb)) break;
        pick.push(r);
        freed += r.rssMb;
      }
      return { pick, why: 'idle' };
    }
  }
  // A busy one only after a while, one per round: it loses the turn it is on.
  const waited = now - (verdict.since ?? now);
  if (!(s.reliefBusySeconds > 0) || waited < s.reliefBusySeconds * 1000) return { pick: [], why: memory ? 'no idle session; busy ones wait' : 'CPU; busy ones wait' };
  const busy = rows.filter((r) => r.status === 'busy').sort((a, b) => (memory ? b.rssMb - a.rssMb : b.cpu - a.cpu));
  return busy.length ? { pick: [busy[0]], why: 'busy' } : { pick: [], why: 'nothing left to deactivate' };
}

/**
 * Which deactivated session to restore now. Pure.
 *   slept      [{ id, at, … }] relief deactivated, oldest first
 *   sessions   this host's rows now
 *   connected  Set of session ids with an active connection (null: unknown — wait)
 * → { restore: entry | null, drop: [{ entry, why }] }
 */
export function planRestore({ slept = [], sessions = [], connected = null, now = Date.now() }) {
  const live = new Set(sessions.map((r) => r?.session_id).filter(Boolean));
  const drop = [];
  let restore = null;
  for (const e of slept) {
    if (live.has(e.id)) drop.push({ entry: e, why: 'running again' });
    else if (now - e.at > SLEPT_MAX_MS) drop.push({ entry: e, why: 'too old' });
    else if (connected && !connected.has(e.id)) drop.push({ entry: e, why: 'no connection' });
    else if (connected && !restore) restore = e;
  }
  return { restore, drop };
}

/**
 * @param deps
 *   settings      () → the `resources` settings (live)
 *   listSessions  async () → this host's rows, fresh (null when discovery failed)
 *   readUse       async (rows) → lib/load.mjs#processUse(...)
 *   sleepSession  async (row) → void (`fleet sleep`, and the iTerm tab)
 *   residents     async () → Set of resident bot names (`on.slack`); their sessions stay
 *   isOperator    (row) → true for the voice operator
 *   file          where what it deactivated is kept until restored (null: memory only)
 *   restoreSession async (id) → `fleet restore` report; throws with `overloaded` under heavy load,
 *                 `exitCode` 3 / `status` 404 when not dormant (null: nothing is restored)
 *   connected     async () → Set of this host's session ids with an active connection, or null
 *                 when a bridge cannot be asked (then nothing is decided this round)
 */
export function createRelief({ settings, listSessions, readUse, sleepSession, residents = async () => new Set(), isOperator = () => false, file = null, restoreSession = null, connected = async () => null, totalMb = Math.round(os.totalmem() / 1024 / 1024), now = Date.now, log = () => {} }) {
  let last = -Infinity;
  let lastRestore = -Infinity;
  let running = false;
  const done = [];
  let slept = null; // [{ id, name, at, tries? }], oldest first — loaded from `file` on first use

  async function loadSlept() {
    if (slept) return slept;
    slept = [];
    if (!file) return slept;
    try {
      const data = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (Array.isArray(data?.slept)) slept = data.slept.filter((e) => typeof e?.id === 'string' && typeof e.at === 'number');
    } catch (err) {
      if (err?.code !== 'ENOENT') log(`[load] relief: cannot read ${file}: ${err.message}`);
    }
    return slept;
  }

  async function saveSlept() {
    if (!file) return;
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ slept }, null, 2), { mode: 0o600 });
      await fsp.rename(tmp, file);
    } catch (err) {
      log(`[load] relief: cannot write ${file}: ${err.message}`);
    }
  }

  async function check(verdict) {
    const s = settings();
    if (running || !s?.enabled || !s.relief || verdict?.state !== 'critical' || verdict.override) return [];
    if (now() - last < RELIEF_EVERY_MS) return [];
    running = true;
    try {
      const sessions = await listSessions();
      if (!sessions?.length) return [];
      const res = await residents().catch(() => new Set());
      const protect = (r) => isOperator(r) || (r.origin?.job && res.has(r.origin.job)) || (r.stack?.lead && r.stack.lead === r.session_id) || r.status === 'waiting';
      const use = (await readUse(sessions).catch(() => null))?.sessions ?? [];
      const { pick, why } = planRelief({ verdict, settings: s, sessions, use, protect, totalMb, now: now() });
      if (!pick.length) {
        if (why !== 'not critical' && why !== 'off') log(`[load] relief: nothing deactivated (${why})`);
        return [];
      }
      last = now();
      const out = [];
      await loadSlept();
      for (const p of pick) {
        try {
          await sleepSession(p.session);
          const rec = { at: now(), id: p.id, name: p.name, status: p.status, rssMb: p.rssMb, cpu: p.cpu };
          done.push(rec);
          out.push(rec);
          slept = [...slept.filter((e) => e.id !== p.id), { id: p.id, name: p.name, at: rec.at }];
          log(`[load] relief: deactivated ${p.status} session "${p.name}" (${p.rssMb} MB, ${p.cpu}% CPU)`);
        } catch (err) {
          log(`[load] relief: could not deactivate "${p.name}": ${err?.message ?? err}`);
        }
      }
      while (done.length > KEEP) done.shift();
      if (out.length) await saveSlept();
      return out;
    } finally {
      running = false;
    }
  }

  /**
   * Once the host is `ok` again (not merely overridden): restore one deactivated session with an
   * active connection per RELIEF_EVERY_MS — its memory shows in the next samples, and a host that
   * goes hot again stops it. Resolves what it restored ([] or [entry]).
   */
  async function recover(verdict) {
    const s = settings();
    const state = verdict?.override?.held ?? verdict?.state;
    if (running || !restoreSession || (s?.enabled && state !== 'ok')) return [];
    if (now() - lastRestore < RELIEF_EVERY_MS) return [];
    await loadSlept();
    if (!slept.length) return [];
    running = true;
    try {
      const sessions = await listSessions();
      if (!sessions) return [];
      const conn = await connected().catch(() => null);
      const { restore, drop } = planRestore({ slept, sessions, connected: conn, now: now() });
      for (const { entry, why } of drop) {
        if (why === 'no connection') log(`[load] relief: "${entry.name ?? entry.id}" stays inactive (no connection) — resume it from Inactive`);
        else if (why === 'too old') log(`[load] relief: "${entry.name ?? entry.id}" not restored, deactivated too long ago`);
      }
      slept = slept.filter((e) => !drop.some((d) => d.entry === e));
      if (!restore) {
        if (drop.length) await saveSlept();
        return [];
      }
      lastRestore = now();
      try {
        await restoreSession(restore.id);
        slept = slept.filter((e) => e !== restore);
        log(`[load] relief: restored "${restore.name ?? restore.id}" (it has a connection), the host has recovered`);
        return [restore];
      } catch (err) {
        if (err?.overloaded) return []; // hot again: the next ok round
        if (err?.exitCode === 3 || err?.status === 404) {
          slept = slept.filter((e) => e !== restore);
          log(`[load] relief: "${restore.name ?? restore.id}" is no longer dormant — nothing to restore`);
        } else {
          restore.tries = (restore.tries ?? 0) + 1;
          log(`[load] relief: could not restore "${restore.name ?? restore.id}": ${err?.message ?? err}`);
          if (restore.tries >= RESTORE_TRIES) slept = slept.filter((e) => e !== restore);
        }
        return [];
      } finally {
        await saveSlept();
      }
    } finally {
      running = false;
    }
  }

  /** What it deactivated and has not restored or let go yet (oldest first). */
  const pending = async () => [...(await loadSlept())];

  /** What it deactivated in the last hour, oldest first. */
  const recent = () => done.filter((d) => now() - d.at < RECENT_MS);

  return { check, recent, recover, pending };
}
