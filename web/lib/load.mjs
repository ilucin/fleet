// Host load (plain/internal/core/host-load.plain): this server samples its machine's memory pressure
// and CPU load, keeps a state with hysteresis (`ok` / `hot` / `critical`) and writes it to
// `<fleet state>/load.json`, where the CLI reads it. While the host is `hot` or `critical`, new
// sessions wait: automatic ones (bots, schedule, Slack / GitHub spawns) are held until it
// recovers, one you start asks first (409 `overloaded` → the UI confirms → `ignoreLoad: true`). Nothing else
// is gated: send, peek, kill, tmux keep working, because they are how you get a host back.
//
// Fail-open everywhere: a sample that cannot be read counts as `ok`, a state file older than
// STALE_MS is ignored, and the whole thing is off unless `resources.enabled` is set.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LEVELS = ['ok', 'hot', 'critical'];
export const SAMPLE_MS = 15 * 1000;
/** The CLI and the API ignore a state older than this (the server is down, the machine slept). */
export const STALE_MS = 90 * 1000;
export const DEFAULTS = {
  enabled: false,
  /** 5-minute load average per core (a build that takes every core for a few minutes stays below).
   * It counts only while the 1-minute average per core is at the threshold too, so a host the load
   * has left (a burst at boot) recovers without waiting for the 5-minute average to fall. */
  load: { hot: 3, critical: 5 },
  /** macOS: free memory in % (`kern.memorystatus_level`) below which it is hot / critical. Memory
   * pressure `warn` alone is the kernel compressing, not trouble; `critical` always counts. */
  memory: { hot: 10, critical: 5 },
  /** Linux PSI, avg60 in %: `some` for hot, `full` for critical. */
  psi: { hot: 10, critical: 10 },
  /** How long a higher level must hold before the state goes up (critical: `criticalEnterSeconds`),
   * and a lower one before it comes down. */
  enterSeconds: 300,
  criticalEnterSeconds: 180,
  exitSeconds: 120,
  /** DM the owner when this host goes critical and when it recovers (the Slack bridge's server
   * sends them). Off for a second fleet on the same machine, so one machine alerts once. */
  alerts: true,
  /** Hold new sessions while this many on the host are working (0: no cap). A rough backstop for
   * what the load average sees only minutes later (a stack starting siblings at once). */
  maxBusy: 10,
  /** While critical, make room until the host recovers; sessions are deactivated only when memory is
   * what is short (lib/relief.mjs). */
  relief: true,
  /** …a busy one only once it has been critical this long (0: never). */
  reliefBusySeconds: 180,
  /** …and only a session that uses at least this much memory (MB) when memory is what is short:
   * a light one frees nothing worth its lost context. */
  reliefMinMb: 300,
  /** …and before any session, a process outside them that has grown past `minMb` and is cheaper
   * to restart than a session's context (relief: one per round, each at most every
   * `cooldownMinutes`, default 30; with `minCpu`, also when only the CPU is critical and it uses
   * that much). `match`: a substring of its command; `command`: a shell command that
   * restarts it (none: SIGTERM, for a daemon its clients start again). Only this user's processes. */
  processes: [{ name: 'watchman', match: 'watchman', minMb: 1024 }],
  /** …and before anything else, every orphaned automation browser at least this old (minutes;
   * 0: never): a headless or remote-debugging Chrome whose launcher died (a script that crashed, a
   * session that ended) and that no session owns, so relief cannot see it otherwise. */
  reliefBrowserMinutes: 30,
};

/** A `resources.processes` list → the entries that make sense (anything malformed is left out). */
export function loadProcesses(list) {
  if (!Array.isArray(list)) return DEFAULTS.processes;
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || typeof e.match !== 'string' || !e.match.trim()) continue;
    if (!(typeof e.minMb === 'number' && Number.isFinite(e.minMb) && e.minMb > 0)) continue;
    out.push({
      name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : e.match.trim(),
      match: e.match.trim(),
      minMb: e.minMb,
      ...(typeof e.command === 'string' && e.command.trim() ? { command: e.command.trim() } : {}),
      ...(typeof e.minCpu === 'number' && e.minCpu > 0 ? { minCpu: e.minCpu } : {}),
      ...(typeof e.cooldownMinutes === 'number' && e.cooldownMinutes >= 0 ? { cooldownMinutes: e.cooldownMinutes } : {}),
    });
  }
  return out;
}

const rank = (l) => Math.max(0, LEVELS.indexOf(l));
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
const whole = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);

/** Config `resources` → settings with defaults; anything malformed falls back to the default. */
export function loadSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled === true,
    load: { hot: num(r.load?.hot, DEFAULTS.load.hot), critical: num(r.load?.critical, DEFAULTS.load.critical) },
    memory: { hot: num(r.memory?.hot, DEFAULTS.memory.hot), critical: num(r.memory?.critical, DEFAULTS.memory.critical) },
    psi: { hot: num(r.psi?.hot, DEFAULTS.psi.hot), critical: num(r.psi?.critical, DEFAULTS.psi.critical) },
    enterSeconds: num(r.enterSeconds, DEFAULTS.enterSeconds),
    criticalEnterSeconds: num(r.criticalEnterSeconds, DEFAULTS.criticalEnterSeconds),
    exitSeconds: num(r.exitSeconds, DEFAULTS.exitSeconds),
    alerts: r.alerts !== false,
    maxBusy: whole(r.maxBusy, DEFAULTS.maxBusy),
    relief: r.relief !== false,
    reliefBusySeconds: whole(r.reliefBusySeconds, DEFAULTS.reliefBusySeconds),
    reliefMinMb: whole(r.reliefMinMb, DEFAULTS.reliefMinMb),
    processes: loadProcesses(r.processes),
    reliefBrowserMinutes: whole(r.reliefBrowserMinutes, DEFAULTS.reliefBrowserMinutes),
  };
}

/** Spawns the cap counts as working before the registry shows them (a stack's siblings at once). */
const SPAWN_COUNTS_MS = 30 * 1000;

/**
 * `sysctl -n kern.memorystatus_vm_pressure_level kern.memorystatus_level vm.swapusage` →
 * { pressure, freePct, swapUsedMb }. (An older two-line answer, without the free %, still parses.)
 */
export function parseDarwin(stdout) {
  const lines = String(stdout ?? '').trim().split('\n');
  const level = Number.parseInt(lines[0], 10);
  // 1 normal, 2 warn, 4 critical
  const pressure = level >= 4 ? 'critical' : level >= 2 ? 'warn' : level >= 1 ? 'normal' : null;
  const swapLine = lines.find((l) => /used = /.test(l)) ?? '';
  const used = /used = ([\d.]+)M/.exec(swapLine);
  const free = lines.length >= 3 && /^\s*\d+\s*$/.test(lines[1]) ? Number.parseInt(lines[1], 10) : null;
  return { pressure, freePct: free != null && free >= 0 && free <= 100 ? free : null, swapUsedMb: used ? Math.round(Number(used[1])) : null };
}

/** `/proc/pressure/memory` → { some, full } avg60 in %. */
export function parsePsi(text) {
  const out = { some: null, full: null };
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(some|full) .*avg60=([\d.]+)/.exec(line);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

/** One sample of this machine. Throws when nothing can be read (the caller counts that as ok). */
export async function sampleHost({ platform = process.platform, run, readFile = (p) => fsp.readFile(p, 'utf8') } = {}) {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const [load1, load5] = os.loadavg();
  const r2 = (x) => Math.round(x * 100) / 100;
  // perCore is the 5-minute average; classify counts it only while load1 per core is as high.
  const sample = { cores, load1: r2(load1), load5: r2(load5), perCore: r2(load5 / Math.max(1, cores)) };
  if (platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'kern.memorystatus_level', 'vm.swapusage'], { timeout: 5000 });
    Object.assign(sample, parseDarwin(stdout));
  } else if (platform === 'linux') {
    try {
      sample.psi = parsePsi(await readFile('/proc/pressure/memory'));
    } catch {
      sample.psi = null; // no PSI (old kernel, container): CPU load only
    }
  }
  return sample;
}

/** A sample → { level, reasons }: the worse of memory and CPU. */
export function classify(sample, s = loadSettings({ enabled: true })) {
  let level = 'ok';
  const reasons = [];
  const raise = (l, why) => {
    if (rank(l) > rank(level)) level = l;
    reasons.push(why);
  };
  const mem = s.memory ?? DEFAULTS.memory;
  if (sample.pressure === 'critical') raise('critical', 'memory pressure critical');
  if (sample.freePct != null) {
    if (sample.freePct < mem.critical) raise('critical', `${sample.freePct}% memory free`);
    else if (sample.freePct < mem.hot) raise('hot', `${sample.freePct}% memory free`);
  }
  if (sample.psi) {
    if (sample.psi.full != null && sample.psi.full >= s.psi.critical) raise('critical', `memory stalls ${sample.psi.full}% (full)`);
    else if (sample.psi.some != null && sample.psi.some >= s.psi.hot) raise('hot', `memory stalls ${sample.psi.some}% (some)`);
  }
  // The 5-minute average decides, but only while the 1-minute one is as high: once the load has
  // gone (a burst at boot), the host recovers without waiting for the 5-minute average to fall.
  const now1 = sample.load1 != null && sample.cores ? sample.load1 / Math.max(1, sample.cores) : Infinity;
  const cpu = Math.min(sample.perCore, now1);
  if (cpu >= s.load.critical) raise('critical', `5-min load ${sample.perCore}× cores`);
  else if (cpu >= s.load.hot) raise('hot', `5-min load ${sample.perCore}× cores`);
  return { level, reasons };
}

/**
 * The state machine: `state` follows the sampled level, but only once a higher level has held for
 * `enterSeconds` (or a lower one for `exitSeconds`). Pure: (prev, level, now) → next.
 */
export function step(prev, { level, reasons }, now, s) {
  const p = prev ?? { state: 'ok', since: now, upSince: null, downSince: null, reasons: [] };
  const next = { ...p, level, latest: reasons };
  if (rank(level) > rank(p.state)) {
    next.downSince = null;
    next.upSince = p.upSince ?? now;
    const wait = level === 'critical' ? (s.criticalEnterSeconds ?? s.enterSeconds) : s.enterSeconds;
    if (now - next.upSince >= wait * 1000) Object.assign(next, { state: level, since: now, upSince: null, reasons });
  } else if (rank(level) < rank(p.state)) {
    next.upSince = null;
    next.downSince = p.downSince ?? now;
    if (now - next.downSince >= s.exitSeconds * 1000) Object.assign(next, { state: level, since: now, downSince: null, reasons });
  } else {
    Object.assign(next, { upSince: null, downSince: null });
    if (rank(level) > 0) next.reasons = reasons;
  }
  return next;
}

/** "<host> is under heavy load (…) — …": the one wording the web, the CLI and the UI match on. */
export function busyMessage(host, st) {
  const why = st?.reasons?.length ? ` (${st.reasons.join(', ')})` : '';
  return `${host} is under heavy load${why} — new sessions wait until it recovers`;
}

export const BUSY_MARK = 'is under heavy load';

/** The longest a manual override ("allow new sessions") may run. */
export const MAX_OVERRIDE_MINUTES = 24 * 60;

/**
 * The sampler. It always samples (Settings → Host load shows the numbers even while off), but it
 * holds spawns and writes the state file only while `settings.enabled`. `configure()` applies
 * new settings live; `override(minutes)` lets new sessions start for a while whatever the load.
 */
export function createLoadMonitor({ settings: initial, self, file, run, sample = (o) => sampleHost(o), sessions = null, relief = null, now = Date.now, log = () => {} }) {
  let settings = initial;
  let st = null;
  let lastSample = null;
  let error = null;
  let timer = null;
  let overrideUntil = 0;
  let working = null; // sessions working now (the cap), null when unknown
  let spawns = []; // when this server last started sessions, for the cap

  async function countWorking() {
    if (!sessions) return null;
    try {
      const rows = await sessions();
      return Array.isArray(rows) ? rows.filter((r) => r?.status === 'busy').length : null;
    } catch {
      return null;
    }
  }

  /** The cap's reason, or null: `maxBusy` sessions are working (spawns of the last moments count). */
  function capReason() {
    const max = settings.maxBusy;
    if (!settings.enabled || !(max > 0) || working == null) return null;
    spawns = spawns.filter((t) => now() - t < SPAWN_COUNTS_MS);
    const n = working + spawns.length;
    return n >= max ? `${n} sessions working (cap ${max})` : null;
  }

  async function write(body) {
    if (!file) return;
    if (!body) {
      await fsp.rm(file, { force: true });
      return;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  const overridden = () => overrideUntil > now();

  async function tick() {
    const t = now();
    let cls;
    try {
      lastSample = await sample({ run });
      error = null;
      cls = classify(lastSample, settings);
    } catch (err) {
      // Fail-open: an unreadable machine is not a busy one.
      error = String(err?.message ?? err);
      cls = { level: 'ok', reasons: [] };
    }
    const prevState = st?.state ?? 'ok';
    st = step(st, cls, t, settings);
    working = await countWorking();
    if (st.state !== prevState && settings.enabled) log(`[load] ${self}: ${prevState} → ${st.state}${st.reasons.length ? ` (${st.reasons.join(', ')})` : ''}`);
    if (overrideUntil && !overridden()) {
      overrideUntil = 0;
      log(`[load] ${self}: override ended`);
    }
    try {
      await write(settings.enabled ? current() : null);
    } catch (err) {
      log(`[load] could not write ${file}: ${err.message}`);
    }
    // Critical: deactivate sessions until it recovers (in the background; it has its own pace).
    if (relief && settings.enabled) relief.check(current()).catch((err) => log(`[load] relief: ${err?.message ?? err}`));
    // Recovered: bring back what relief deactivated that someone may be waiting on.
    if (relief?.recover) relief.recover(current()).catch((err) => log(`[load] relief restore: ${err?.message ?? err}`));
    return current();
  }

  /** The verdict: what holds spawns (`state`), what the sample says now (`level`), the numbers. */
  function current() {
    if (!st) return null;
    // An override reads as ok to everyone that gates on it (the CLI, the spawner, the alerts).
    const state = overridden() ? 'ok' : st.state;
    const cap = overridden() ? null : capReason();
    const done = relief?.recent() ?? [];
    return {
      state,
      since: st.since,
      reasons: state === 'ok' ? [] : st.reasons,
      level: st.level,
      latest: st.latest ?? [],
      sample: lastSample,
      ...(working != null ? { working: { count: working, max: settings.maxBusy } } : {}),
      // Holds new sessions like `hot` (the CLI reads it too), without being a load level.
      ...(cap ? { cap: { reason: cap } } : {}),
      ...(done.length ? { relief: done } : {}),
      ...(overridden() ? { override: { until: overrideUntil, held: st.state } } : {}),
      ...(error ? { error } : {}),
      updatedAt: now(),
    };
  }

  /** The 409 a spawn answers on a busy host, or null. */
  function busy() {
    if (!settings.enabled) return null;
    const c = current();
    if (!c) return null;
    if (c.state !== 'ok') return busyMessage(self, c);
    return c.cap ? busyMessage(self, { reasons: [c.cap.reason] }) : null;
  }

  return {
    tick,
    current,
    busy,
    enabled: () => settings.enabled,
    /** A session was just started here: the cap counts it until the registry shows it. */
    noteSpawn() {
      spawns.push(now());
    },
    settings: () => settings,
    /** New settings, live (Settings → Host load); the state machine keeps its history. */
    configure(next) {
      const was = settings.enabled;
      settings = next;
      if (was !== next.enabled) log(`[load] ${self}: monitor ${next.enabled ? 'on' : 'off'}`);
      return tick();
    },
    /** Let new sessions start for `minutes` whatever the load (0: end it now). */
    override(minutes) {
      overrideUntil = minutes > 0 ? now() + Math.min(minutes, MAX_OVERRIDE_MINUTES) * 60 * 1000 : 0;
      log(`[load] ${self}: ${minutes > 0 ? `new sessions allowed for ${minutes} min whatever the load` : 'override cleared'}`);
      return tick();
    },
    start() {
      tick().catch(() => {});
      timer = setInterval(() => tick().catch(() => {}), SAMPLE_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/**
 * `ps -axo pid=,ppid=,rss=,pcpu=,comm=` → [{ pid, ppid, rssKb, cpu, comm }]; with `{ full: true }`
 * the format is PS_FULL (`pid=,ppid=,pgid=,uid=,rss=,pcpu=,comm=`) and each row carries `pgid`
 * and `uid` too.
 */
export const PS_FULL = 'pid=,ppid=,pgid=,uid=,rss=,pcpu=,comm=';
export function parsePs(stdout, { full = false } = {}) {
  const out = [];
  const re = full ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/ : /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/;
  for (const line of String(stdout ?? '').split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    if (full) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), rssKb: Number(m[5]), cpu: Number(m[6]), comm: m[7] });
    else out.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpu: Number(m[4]), comm: m[5] });
  }
  return out;
}

/**
 * macOS `top -l 1 -stats pid,mem` → Map pid → footprint in KB. The footprint counts the memory the
 * kernel compressed or swapped out, which RSS does not: an idle agent whose memory went to the
 * compressor shows a few MB of RSS and still holds hundreds.
 */
export function parseTopMem(stdout) {
  const out = new Map();
  const unit = { B: 1 / 1024, K: 1, M: 1024, G: 1024 * 1024, T: 1024 * 1024 * 1024 };
  let table = false;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!table) {
      table = /^\s*PID\s+MEM\b/.test(line);
      continue;
    }
    const m = /^\s*(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/.exec(line);
    if (m) out.set(Number(m[1]), Math.round(Number(m[2]) * unit[m[3]]));
  }
  return out;
}

/**
 * What uses this machine: each session's processes summed (its agent, everything it runs, and what
 * it left running in the background: the rest of the agent's process group, which a `nohup` or a
 * `&` keeps after its parent is gone), heaviest first, and the heaviest other processes.
 * `sessions`: this host's rows (`pid`). `footprint`: Map pid → KB (parseTopMem); where it has a
 * process, its footprint is the memory counted (`rssMb`), otherwise its RSS.
 */
export function processUse(procs, sessions = [], { others = 8, footprint = null } = {}) {
  const memKb = (p) => footprint?.get(p.pid) ?? p.rssKb;
  const kids = new Map();
  const groups = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
    if (p.pgid > 1) {
      if (!groups.has(p.pgid)) groups.set(p.pgid, []);
      groups.get(p.pgid).push(p);
    }
  }
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const claimed = new Set();
  const tree = (roots) => {
    const all = [];
    const stack = [...roots];
    while (stack.length) {
      const x = stack.pop();
      const p = byPid.get(x);
      if (!p || claimed.has(x)) continue;
      claimed.add(x);
      all.push(p);
      for (const k of kids.get(x) ?? []) stack.push(k.pid);
    }
    return all;
  };
  const mb = (kb) => Math.round(kb / 1024);
  const found = [];
  // Every session's own tree first, so a group never takes what another session's tree holds.
  for (const s of sessions) {
    if (!Number.isInteger(s?.pid) || !byPid.has(s.pid)) continue;
    found.push({ s, t: tree([s.pid]) });
  }
  // Then what its agent's group left behind (only a group the agent leads: never a shell's or a
  // terminal's group that other sessions share).
  for (const f of found) {
    const g = byPid.get(f.s.pid)?.pgid;
    if (!(g > 1) || g !== f.s.pid) continue;
    f.t.push(...tree((groups.get(g) ?? []).map((p) => p.pid)));
  }
  const rows = found.map(({ s, t }) => ({
    id: s.session_id ?? null,
    name: s.name || s.tmux_session || s.title || `pid ${s.pid}`,
    status: s.status ?? null,
    pid: s.pid,
    processes: t.length,
    pids: t.map((p) => p.pid),
    rssMb: mb(t.reduce((a, p) => a + memKb(p), 0)),
    cpu: Math.round(t.reduce((a, p) => a + p.cpu, 0) * 10) / 10,
  }));
  rows.sort((a, b) => b.rssMb - a.rssMb);
  const rest = procs
    .filter((p) => !claimed.has(p.pid))
    .sort((a, b) => memKb(b) - memKb(a))
    .slice(0, others)
    .map((p) => ({ pid: p.pid, name: path.basename(p.comm), rssMb: mb(memKb(p)), cpu: p.cpu }));
  const total = procs.reduce((a, p) => a + memKb(p), 0);
  return { sessions: rows, others: rest, totalMb: mb(total), sessionsMb: rows.reduce((a, r) => a + r.rssMb, 0) };
}

/**
 * This user's processes whose command contains an entry's `match` (`resources.processes`), summed
 * per entry: [{ entry, pids, mb, cpu }], heaviest first. Pure.
 */
export function matchProcesses(procs, entries = [], { uid = process.getuid?.() ?? null, footprint = null } = {}) {
  const out = [];
  for (const entry of entries) {
    const hit = procs.filter((p) => (uid == null || p.uid == null || p.uid === uid) && p.comm.includes(entry.match));
    if (!hit.length) continue;
    const kb = hit.reduce((a, p) => a + (footprint?.get(p.pid) ?? p.rssKb), 0);
    out.push({ entry, pids: hit.map((p) => p.pid), mb: Math.round(kb / 1024), cpu: Math.round(hit.reduce((a, p) => a + p.cpu, 0) * 10) / 10 });
  }
  return out.sort((a, b) => b.mb - a.mb);
}

/** `ps` format for orphanBrowsers: the full command line, which `comm` does not carry. */
export const PS_BROWSERS = 'pid=,ppid=,uid=,etime=,rss=,pcpu=,command=';

/** `ps` etime (`[[dd-]hh:]mm:ss`) → seconds; null when it does not parse. */
export function parseEtime(s) {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(String(s ?? '').trim());
  if (!m) return null;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

/** A Chrome-family executable (Chrome, Chrome for Testing, Chromium, chrome-headless-shell, Edge). */
const BROWSER_EXE = /(?:^|\/)(?:Google Chrome(?: for Testing)?|Chromium|chrome-headless-shell|chrome|chromium|Microsoft Edge)(?=\s+--|\s*$)/;
/** Only a browser a tool drives: the user's own Chrome never carries these. */
const AUTOMATION = /\s--(?:remote-debugging-(?:port|pipe)|headless)\b/;

/**
 * Orphaned automation browsers (relief): this user's Chrome-family main processes (not a
 * `--type=` helper) whose parent is gone (ppid 1), that a tool drives (`--headless`,
 * `--remote-debugging-port/pipe`) and are at least `minAgeS` old, each with its helpers summed:
 * [{ pid, pids, name, ageS, mb, cpu }], heaviest CPU first. Pure.
 */
export function orphanBrowsers(stdout, { uid = process.getuid?.() ?? null, minAgeS = 30 * 60 } = {}) {
  const procs = [];
  for (const line of String(stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), ageS: parseEtime(m[4]), rssKb: Number(m[5]), cpu: Number(m[6]), cmd: m[7] });
  }
  const kids = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const out = [];
  for (const p of procs) {
    if (p.ppid !== 1 || (uid != null && p.uid !== uid) || p.ageS == null || p.ageS < minAgeS) continue;
    if (!BROWSER_EXE.test(p.cmd) || / --type=/.test(p.cmd) || !AUTOMATION.test(p.cmd)) continue;
    const all = [];
    const stack = [p];
    while (stack.length) {
      const x = stack.pop();
      all.push(x);
      stack.push(...(kids.get(x.pid) ?? []));
    }
    const exe = BROWSER_EXE.exec(p.cmd)[0].replace(/^\//, '');
    out.push({ pid: p.pid, pids: all.map((x) => x.pid), name: exe, ageS: p.ageS, mb: Math.round(all.reduce((a, x) => a + x.rssKb, 0) / 1024), cpu: Math.round(all.reduce((a, x) => a + x.cpu, 0) * 10) / 10 });
  }
  return out.sort((a, b) => b.cpu - a.cpu);
}

/** Run `ps` here → orphanBrowsers. */
export async function readOrphanBrowsers({ run, minAgeS }) {
  const { stdout } = await run('/bin/ps', ['-axww', '-o', PS_BROWSERS], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
  return orphanBrowsers(stdout, { minAgeS });
}

/**
 * Run `ps` (and on macOS `top`, for the footprints) here and break it down by session. With
 * `processes` (`resources.processes`), the matched ones come back too (`matched`).
 */
export async function readProcessUse({ run, sessions, processes = null, platform = process.platform }) {
  const { stdout } = await run('/bin/ps', ['-axo', PS_FULL], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
  let footprint = null;
  if (platform === 'darwin') {
    try {
      footprint = parseTopMem((await run('/usr/bin/top', ['-l', '1', '-stats', 'pid,mem'], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 })).stdout);
    } catch {
      footprint = null; // RSS then
    }
  }
  const procs = parsePs(stdout, { full: true });
  const use = processUse(procs, sessions, { footprint });
  return processes ? { ...use, matched: matchProcesses(procs, processes, { footprint }) } : use;
}

/** A state from a peer or the file: null when absent, malformed or stale. */
export function freshState(x, now = Date.now()) {
  if (!x || typeof x !== 'object' || !LEVELS.includes(x.state)) return null;
  if (typeof x.updatedAt !== 'number' || now - x.updatedAt > STALE_MS) return null;
  return x;
}

/**
 * On the Slack bridge's server: watch every host's load (this one's monitor, the peers'
 * `/api/load`) and DM the owner when one goes up, gets worse or recovers. A peer that does not
 * answer is skipped (a sleeping laptop is not an alert). What was last told is kept in `file`, so
 * a restart does not repeat it.
 */
export function createLoadAlerts({ hosts, fetchLoad, notify, file, now = Date.now, log = () => {} }) {
  let told = null;

  async function load() {
    if (told) return;
    try {
      told = JSON.parse(await fsp.readFile(file, 'utf8')) ?? {};
    } catch {
      told = {};
    }
  }
  async function save() {
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(told), { mode: 0o600 });
    } catch (err) {
      log(`[load] could not write ${file}: ${err.message}`);
    }
  }

  // Only `critical` is worth a DM: `hot` holds automatic sessions quietly (the gauge in the UI
  // shows it) and passes on its own. The recovery DM follows only a critical one.
  function text(host, st, prev) {
    if (st.state !== 'critical') {
      const mins = prev?.since ? Math.max(1, Math.round((now() - prev.since) / 60000)) : null;
      const still = st.state === 'hot' ? ' It is still busy, so automatic sessions keep waiting a little.' : ' New sessions start again; held ones go in now.';
      return `:white_check_mark: *${host}* is no longer critical${mins ? ` (after ${mins} min)` : ''}.${still}`;
    }
    const why = st.reasons?.length ? `: ${st.reasons.join(', ')}` : '';
    return `:rotating_light: *${host}* is critically loaded${why}. New automatic sessions wait until it recovers; one you start asks first.`;
  }

  /** "a (1.2 GB), b (800 MB)" */
  const named = (list) => list.map((d) => `${d.name} (${d.rssMb >= 1024 ? `${(d.rssMb / 1024).toFixed(1)} GB` : `${d.rssMb} MB`}${d.status === 'busy' ? ', was working' : ''})`).join(', ');

  async function tick() {
    await load();
    let changed = false;
    for (const host of hosts()) {
      let st;
      try {
        st = freshState(await fetchLoad(host), now());
      } catch {
        st = null;
      }
      if (!st) continue;
      const prev = told[host] ?? {};
      // What relief deactivated there since the last DM (lib/relief.mjs).
      const fresh = (st.relief ?? []).filter((d) => typeof d?.at === 'number' && d.at > (prev.reliefAt ?? 0));
      if (fresh.length) {
        try {
          const browsers = fresh.filter((d) => d.status === 'browsers');
          const procs = fresh.filter((d) => d.status === 'process');
          const slept = fresh.filter((d) => d.status !== 'process' && d.status !== 'browsers');
          const parts = [];
          if (browsers.length) parts.push(`stopped ${named(browsers)} (headless Chrome left behind by a script or session)`);
          if (procs.length) parts.push(`restarted ${named(procs)}`);
          if (slept.length) parts.push(`deactivated ${slept.length === 1 ? 'a session' : `${slept.length} sessions`}: ${named(slept)}`);
          const back = slept.length ? ` Once it has recovered, ${slept.length === 1 ? 'the session comes' : 'the sessions come'} back by themselves, one at a time; one that was working is told to go on.` : '';
          await notify(`:zzz: To bring *${host}* back from critical, Fleet ${parts.join(' and ')}.${back}`);
          log(`[load] told the owner: relief on ${host} (${fresh.length})`);
          told[host] = { ...(told[host] ?? prev), reliefAt: Math.max(...fresh.map((d) => d.at)) };
          changed = true;
        } catch (err) {
          log(`[load] could not DM the owner about ${host}: ${err.message}`);
        }
      }
      // An override (Settings → Host load) is someone acting on it, not a recovery: no message.
      if (st.override) continue;
      const wasCritical = prev.critical ?? prev.state === 'critical'; // older files kept `state`
      const critical = st.state === 'critical';
      if (critical === wasCritical) continue;
      try {
        await notify(text(host, st, { since: prev.since }));
        log(`[load] told the owner: ${host} ${critical ? 'critical' : `no longer critical (${st.state})`}`);
        told[host] = { ...(told[host] ?? {}), critical, since: critical ? st.since ?? now() : null };
        changed = true;
      } catch (err) {
        log(`[load] could not DM the owner about ${host}: ${err.message}`);
      }
    }
    if (changed) await save();
  }

  return { tick };
}
