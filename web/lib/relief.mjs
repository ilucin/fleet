// Load relief (plain/internal/core/host-load.plain): while this host is `critical`, the web
// server deactivates sessions (`fleet sleep`: the agent ends, the session stays resumable from
// Inactive; what it left running in the background goes too) until it recovers, so a shed that
// runs out of memory comes back by itself instead of freezing. Only when memory is short: a busy CPU
// slows the machine but does not take it down, so it costs no session its work. The heaviest go first
// (footprint, with what the kernel compressed), and a light one is never touched: it frees nothing
// worth its lost context. An idle one is preferred to a working one of about the same weight; a
// working one only once the host has been critical for `reliefBusySeconds`. One whose main thread is
// idle while its subagents or background shells run is working: they die with it.
// Unhurried: a round, then RELIEF_EVERY_MS to see what it freed.
// Before anything, orphaned automation browsers go: a headless or remote-debugging Chrome whose
// launcher died (a crashed script, an ended session) at least `reliefBrowserMinutes` ago. No
// session owns them, so they would never count against one, and nothing else would stop them.
// Then, before any session, a process outside them that has outgrown its `resources.processes`
// entry (a file watcher, a VM) is restarted: it is cheaper than a session's context. One per round.
// Never: the voice operator, a resident bot's session, a stack's lead, a session waiting on you,
// one without a session id, one relief brought back in the last RESTORED_GRACE_MS.
//
// Restore (plain/internal/core/host-load.plain): what relief deactivated is kept in
// `<fleet state>/relief.json` (a restart keeps it). Once the host is `ok` again, all of it comes
// back, one at a time — the ones with an active connection (Slack, GitHub, Productive: someone may
// be waiting) first, then the oldest — each only once the host has stayed ok for RESTORE_EVERY_MS
// since the last and has room for it, and none while it is hot again. One that was working when it
// was deactivated is told so once it is idle again (`onRestored`), so it picks its task up.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** At most one round per this long: what a round freed shows in the samples only after a while. */
export const RELIEF_EVERY_MS = 2 * 60 * 1000;
/** At most this many sessions per round (memory: as many as it takes to get back to `hot`). */
export const RELIEF_MAX_PER_ROUND = 3;
/** An idle session counts this much heavier than a working one of the same weight. */
const IDLE_BONUS = 2;
/** One relief brought back is left alone this long (no restore → critical → deactivate loop). */
export const RESTORED_GRACE_MS = 15 * 60 * 1000;
/** Once ok, one restore per this long at most: its memory shows before the next one comes. */
export const RESTORE_EVERY_MS = 3 * 60 * 1000;
/** Kept for the UI and the owner's DM. */
const KEEP = 20;
export const RECENT_MS = 60 * 60 * 1000;
/** What relief deactivated is restored for this long at most (older: left in Inactive). */
export const SLEPT_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** A restore that fails (not "under heavy load", not "not dormant") is tried this many times. */
const RESTORE_TRIES = 3;

/** What a session that was working when relief deactivated it is told once it is back. */
export const RELIEF_RESUME_PROMPT =
  'Fleet deactivated this session while you were working, because the machine ran critically low on resources. It has recovered and the session is back. Continue the task you were on where you left off (check what was already done before redoing anything).';

/** A process entry is left alone this long after relief restarted it (unless it says otherwise). */
export const PROCESS_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Which outside process to restart this round, before any session. Pure.
 *   matched   lib/load.mjs#matchProcesses(...) — [{ entry, pids, mb, cpu }]
 *   acted     Map entry name → when relief last restarted it
 * → { entry, pids, mb, cpu } | null
 */
export function planProcess({ verdict, settings: s, matched = [], acted = new Map(), now = Date.now() }) {
  if (!s?.enabled || !s.relief) return null;
  if (!verdict || verdict.override || verdict.state !== 'critical' || verdict.level !== 'critical') return null;
  const memory = memoryBound(verdict.sample, s);
  const due = (m) => now - (acted.get(m.entry.name) ?? -Infinity) >= (m.entry.cooldownMinutes != null ? m.entry.cooldownMinutes * 60 * 1000 : PROCESS_COOLDOWN_MS);
  const heavy = (m) => (memory ? m.mb >= m.entry.minMb : m.entry.minCpu > 0 && m.cpu >= m.entry.minCpu);
  const list = matched.filter((m) => heavy(m) && due(m));
  if (!memory) list.sort((a, b) => b.cpu - a.cpu);
  return list[0] ?? null;
}

/** `busy` too for an idle main thread with subagents or background shells running. */
function workStatus(r) {
  const b = r.background;
  return r.status === 'idle' && (b?.agents?.length || b?.waiting?.length || b?.shells > 0) ? 'busy' : r.status;
}

/** Is the critical verdict about memory (deactivating heavy sessions frees it) or only CPU? */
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
 *   use        lib/load.mjs#processUse(...).sessions — rssMb / cpu / pids per session id
 *   protect    (row) → true for a session never to touch
 *   totalMb    this machine's memory
 * → { pick: [{ id, name, status, rssMb, cpu, pids, session }], why } (pick empty: nothing to do / nothing left)
 */
export function planRelief({ verdict, settings: s, sessions = [], use = [], protect = () => false, totalMb = 0, now = Date.now() }) {
  if (!s?.enabled || !s.relief) return { pick: [], why: 'off' };
  if (!verdict || verdict.override || verdict.state !== 'critical' || verdict.level !== 'critical') return { pick: [], why: 'not critical' };
  if (!memoryBound(verdict.sample, s)) return { pick: [], why: 'cpu only' };
  const byId = new Map(use.map((u) => [u.id, u]));
  const min = s.reliefMinMb ?? 0;
  const waited = now - (verdict.since ?? now);
  const busyOk = s.reliefBusySeconds > 0 && waited >= s.reliefBusySeconds * 1000;
  const rows = sessions
    .filter((r) => typeof r?.session_id === 'string' && !r.session_id.startsWith('pid-') && !protect(r))
    .filter((r) => r.status === 'idle' || r.status === 'busy')
    .map((r) => {
      const u = byId.get(r.session_id);
      return { id: r.session_id, name: r.name || r.title || r.tmux_session || r.session_id, status: workStatus(r), rssMb: u?.rssMb ?? 0, cpu: u?.cpu ?? 0, pids: u?.pids ?? [], session: r };
    })
    .filter((r) => r.rssMb >= min);
  const candidates = rows
    .filter((r) => r.status === 'idle' || busyOk)
    .sort((a, b) => b.rssMb * (b.status === 'idle' ? IDLE_BONUS : 1) - a.rssMb * (a.status === 'idle' ? IDLE_BONUS : 1));
  if (!candidates.length) {
    if (rows.length) return { pick: [], why: 'only working sessions are heavy; they wait' };
    return { pick: [], why: `no session uses ${min} MB or more` };
  }
  // Enough to get free memory back above the `hot` line (one at least, a few at most); at most
  // one working session per round, it loses the turn it was on.
  const free = verdict.sample?.freePct;
  const needMb = free != null && totalMb > 0 ? ((s.memory.hot - free) / 100) * totalMb : 0;
  const pick = [];
  let freed = 0;
  let busy = 0;
  for (const r of candidates) {
    if (pick.length >= RELIEF_MAX_PER_ROUND || (pick.length && freed >= needMb)) break;
    if (r.status === 'busy' && busy >= 1) continue;
    if (r.status === 'busy') busy++;
    pick.push(r);
    freed += r.rssMb;
  }
  return { pick, why: 'memory' };
}

/**
 * Which deactivated session to restore now. Pure.
 *   slept      [{ id, at, mb?, … }] relief deactivated, oldest first
 *   sessions   this host's rows now
 *   connected  Set of session ids with an active connection (null: unknown — no one goes first)
 *   roomMb     memory the host can give before it is hot again (null: unknown — no limit)
 * → { restore: entry | null, drop: [{ entry, why }] }
 */
export function planRestore({ slept = [], sessions = [], connected = null, roomMb = null, now = Date.now() }) {
  const live = new Set(sessions.map((r) => r?.session_id).filter(Boolean));
  const drop = [];
  const keep = [];
  for (const e of slept) {
    if (live.has(e.id)) drop.push({ entry: e, why: 'running again' });
    else if (now - e.at > SLEPT_MAX_MS) drop.push({ entry: e, why: 'too old' });
    else keep.push(e);
  }
  const fits = (e) => roomMb == null || !(e.mb > 0) || e.mb <= roomMb;
  const first = connected ? keep.filter((e) => connected.has(e.id)) : [];
  const restore = first.find(fits) ?? keep.find((e) => !first.includes(e) && fits(e)) ?? null;
  return { restore, drop };
}

/**
 * @param deps
 *   settings      () → the `resources` settings (live)
 *   listSessions  async () → this host's rows, fresh (null when discovery failed)
 *   readUse       async (rows) → lib/load.mjs#readProcessUse(...) (`matched`: the outside processes)
 *   restartProcess async ({ entry, pids, mb }) → void: run its `command`, else SIGTERM its pids
 *   readBrowsers  async (minAgeS) → lib/load.mjs#orphanBrowsers(...) (null: relief leaves browsers be)
 *   killBrowsers  async ([{ pid, pids }]) → void: SIGTERM each, SIGKILL what is left
 *   onRestored    async (entry) → void: a restored session that was working is told to go on
 *   sleepSession  async (row, pids) → void (`fleet sleep`, the iTerm tab, and what is left of `pids`)
 *   residents     async () → Set of resident bot names (`on.slack`, `on.always`); their sessions stay
 *   isOperator    (row) → true for the voice operator
 *   file          where what it deactivated is kept until restored (null: memory only)
 *   restoreSession async (id) → `fleet restore` report; throws with `overloaded` under heavy load,
 *                 `exitCode` 3 / `status` 404 when not dormant (null: nothing is restored)
 *   connected     async () → Set of this host's session ids with an active connection, or null
 *                 when a bridge cannot be asked (then they do not go first this round)
 */
export function createRelief({ settings, listSessions, readUse, sleepSession, restartProcess = null, readBrowsers = null, killBrowsers = null, onRestored = async () => {}, residents = async () => new Set(), isOperator = () => false, file = null, restoreSession = null, connected = async () => null, totalMb = Math.round(os.totalmem() / 1024 / 1024), now = Date.now, log = () => {} }) {
  let last = -Infinity;
  let lastRestore = -Infinity;
  let okSince = null; // when the host was last seen going ok (a restore waits RESTORE_EVERY_MS after it)
  const restoredAt = new Map(); // id → when relief brought it back (left alone RESTORED_GRACE_MS)
  const acted = new Map(); // process entry name → when relief last restarted it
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
      // Orphaned automation browsers first, all of them: nobody uses them, and they were what
      // stopped a shed whose sessions were all light.
      if (readBrowsers && killBrowsers && s.reliefBrowserMinutes > 0) {
        const orphans = await readBrowsers(s.reliefBrowserMinutes * 60).catch((err) => {
          log(`[load] relief: cannot list browsers: ${err?.message ?? err}`);
          return [];
        });
        if (orphans.length) {
          last = now();
          try {
            await killBrowsers(orphans);
            const mb = orphans.reduce((a, b) => a + b.mb, 0);
            const cpu = Math.round(orphans.reduce((a, b) => a + b.cpu, 0));
            const n = orphans.reduce((a, b) => a + b.pids.length, 0);
            const rec = { at: now(), id: null, name: `${orphans.length} orphaned browser${orphans.length === 1 ? '' : 's'}`, status: 'browsers', rssMb: mb, cpu };
            done.push(rec);
            while (done.length > KEEP) done.shift();
            log(`[load] relief: stopped ${rec.name} (${mb} MB, ${cpu}% CPU, ${n} processes: ${orphans.map((o) => `${o.name} ${o.pid}, ${Math.round(o.ageS / 60)} min`).join('; ')})`);
            return [rec];
          } catch (err) {
            log(`[load] relief: could not stop orphaned browsers: ${err?.message ?? err}`);
          }
        }
      }
      const sessions = (await listSessions()) ?? [];
      const res = await residents().catch(() => new Set());
      for (const [id, at] of restoredAt) if (now() - at >= RESTORED_GRACE_MS) restoredAt.delete(id);
      const protect = (r) => isOperator(r) || (r.origin?.job && res.has(r.origin.job)) || (r.stack?.lead && r.stack.lead === r.session_id) || r.status === 'waiting' || restoredAt.has(r.session_id);
      const used = await readUse(sessions).catch(() => null);
      const use = used?.sessions ?? [];
      // An outside process that has outgrown itself goes first, alone: its memory shows by the next round.
      const proc = restartProcess ? planProcess({ verdict, settings: s, matched: used?.matched ?? [], acted, now: now() }) : null;
      if (proc) {
        last = now();
        acted.set(proc.entry.name, now());
        try {
          await restartProcess(proc);
          const rec = { at: now(), id: null, name: proc.entry.name, status: 'process', rssMb: proc.mb, cpu: proc.cpu };
          done.push(rec);
          while (done.length > KEEP) done.shift();
          log(`[load] relief: restarted ${proc.entry.name} (${proc.mb} MB, ${proc.cpu}% CPU, ${proc.pids.length} process${proc.pids.length === 1 ? '' : 'es'}; ${proc.entry.command ? 'its command' : 'SIGTERM'})`);
          return [rec];
        } catch (err) {
          log(`[load] relief: could not restart ${proc.entry.name}: ${err?.message ?? err}`);
          // On to the sessions this same round: the host is still critical.
        }
      }
      if (!sessions.length) return [];
      const { pick, why } = planRelief({ verdict, settings: s, sessions, use, protect, totalMb, now: now() });
      if (!pick.length) {
        if (!['not critical', 'off', 'cpu only'].includes(why)) log(`[load] relief: nothing deactivated (${why})`);
        return [];
      }
      last = now();
      const out = [];
      await loadSlept();
      for (const p of pick) {
        try {
          await sleepSession(p.session, p.pids);
          const rec = { at: now(), id: p.id, name: p.name, status: p.status, rssMb: p.rssMb, cpu: p.cpu };
          done.push(rec);
          out.push(rec);
          slept = [...slept.filter((e) => e.id !== p.id), { id: p.id, name: p.name, at: rec.at, mb: p.rssMb, status: p.status }];
          log(`[load] relief: deactivated ${p.status} session "${p.name}" (${p.rssMb} MB, ${p.cpu}% CPU, ${p.pids.length || 1} process${p.pids.length === 1 ? '' : 'es'}; ${why})`);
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
   * Once the host is `ok` again (not merely overridden) and its latest sample is too: restore what
   * relief deactivated, one at a time, each once the host has stayed ok RESTORE_EVERY_MS since it
   * recovered or since the last one, and only one that fits in the memory it has before it is hot
   * again. Connected ones first, then the oldest. Resolves what it restored ([] or [entry]).
   */
  async function recover(verdict) {
    const s = settings();
    const state = verdict?.override?.held ?? verdict?.state;
    const settled = !s?.enabled || (state === 'ok' && (verdict?.level ?? 'ok') === 'ok');
    if (!settled) {
      okSince = null;
      return [];
    }
    if (okSince == null) okSince = now();
    if (running || !restoreSession) return [];
    if (now() - Math.max(okSince, lastRestore) < RESTORE_EVERY_MS) return [];
    await loadSlept();
    if (!slept.length) return [];
    running = true;
    try {
      const sessions = await listSessions();
      if (!sessions) return [];
      const conn = await connected().catch(() => null);
      const free = verdict?.sample?.freePct;
      const roomMb = s?.enabled && free != null && totalMb > 0 ? Math.max(0, ((free - s.memory.hot) / 100) * totalMb) : null;
      const { restore, drop } = planRestore({ slept, sessions, connected: conn, roomMb, now: now() });
      for (const { entry, why } of drop) {
        if (why === 'too old') log(`[load] relief: "${entry.name ?? entry.id}" not restored, deactivated too long ago — resume it from Inactive`);
      }
      slept = slept.filter((e) => !drop.some((d) => d.entry === e));
      if (!restore) {
        if (drop.length) await saveSlept();
        if (slept.length) log(`[load] relief: ${slept.length} deactivated session${slept.length === 1 ? '' : 's'} wait for room (${Math.round(roomMb ?? 0)} MB before hot)`);
        lastRestore = now();
        return [];
      }
      lastRestore = now();
      try {
        await restoreSession(restore.id, restore);
        slept = slept.filter((e) => e !== restore);
        restoredAt.set(restore.id, now());
        if (restore.status === 'busy') await Promise.resolve(onRestored(restore)).catch((err) => log(`[load] relief: could not tell "${restore.name ?? restore.id}" to go on: ${err?.message ?? err}`));
        log(`[load] relief: restored "${restore.name ?? restore.id}"${conn?.has(restore.id) ? ' (it has a connection)' : ''}, the host has recovered${slept.length ? ` — ${slept.length} to go` : ''}`);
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
