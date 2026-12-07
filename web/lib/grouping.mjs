// Smart grouping for the Board view. One host's server (config `grouping.host`, or the
// one with `web.grouping.enabled`) runs `fleet group` over the whole merged fleet on a
// schedule and serves the result as GET /api/groups; every other server proxies there.
//
// The CLI owns the logic and the state file (stable ids, incremental classification,
// hourly consolidation, repo fallback — plain/internal/core/grouping.plain); this
// module only decides *when* to run it and feeds it the merged `/api/fleet` snapshot on
// stdin, so the grouping host needs no ssh to its peers. A run with nothing new costs no
// model call (the CLI checks), so the schedule can be frequent; on top of it a cheap
// check runs the pass early when live sessions show up that no group knows yet.

/** Keys `host/id` of every live session in a `/api/fleet` body (ok hosts only). */
export function liveKeys(fleet) {
  const keys = new Set();
  for (const h of fleet?.hosts ?? []) {
    if (h?.ok === false) continue;
    for (const s of h?.sessions ?? []) {
      const id = s?.session_id || (s?.pid != null ? String(s.pid) : null);
      if (id) keys.add(`${s.host || h.name}/${id}`);
    }
  }
  return keys;
}

/** Keys `host/id` of every member of a `fleet group --json` report. */
export function memberKeys(report) {
  const keys = new Set();
  for (const g of report?.groups ?? []) for (const m of g?.members ?? []) keys.add(`${m.host}/${m.id}`);
  return keys;
}

/** A report's groups, reduced to what the API serves. */
function publicGroups(report) {
  return (report?.groups ?? []).map((g) => ({
    id: String(g.id),
    label: String(g.label),
    description: g.description ?? null,
    source: g.source ?? 'llm',
    // `dormant: true` (only when true): the session is dormant on its host (a reboot left it).
    members: (g.members ?? []).map((m) => ({ host: String(m.host), id: String(m.id), ...(m.dormant === true ? { dormant: true } : {}) })),
  }));
}

/** A report's lanes (configured order), reduced to what the API serves; [] when lanes are off. */
function publicLanes(report) {
  return (report?.lanes ?? []).map((l) => ({
    id: String(l.id),
    label: String(l.label),
    description: l.description ?? null,
    default: l.default === true,
    members: (l.members ?? []).map((m) => ({ host: String(m.host), id: String(m.id), source: String(m.source ?? 'llm') })),
  }));
}

/**
 * The fleet body with `pr: { pr, author, mine }` on every session that works on one of `prs`
 * (`fleet prs --json` of this host): a session in a linked worktree of the PR's repo on its head
 * branch (or `pr-<n>`, a fork's PR checked out by `fleet pr checkout`), as the web UI links them.
 * A repo's main checkout never links. Lane rules (`pr: mine | others`) read it; nothing else does.
 */
export function withPrHints(fleet, prs) {
  const user = String(prs?.user ?? '').toLowerCase();
  const byBranch = new Map();
  for (const p of prs?.prs ?? []) {
    if (!p?.owner || !p?.repo || !p?.number) continue;
    const repo = `${p.owner}/${p.repo}`.toLowerCase();
    for (const b of [p.headBranch, `pr-${p.number}`]) if (b && !byBranch.has(`${repo} ${b}`)) byBranch.set(`${repo} ${b}`, p);
  }
  if (!byBranch.size || !fleet?.hosts) return fleet;
  return {
    ...fleet,
    hosts: fleet.hosts.map((h) => ({
      ...h,
      sessions: (h?.sessions ?? []).map((s) => {
        const g = s?.git;
        const p = g?.linked && g.repo && g.branch ? byBranch.get(`${String(g.repo).toLowerCase()} ${g.branch}`) : null;
        if (!p) return s;
        const author = String(p.author ?? '');
        return { ...s, pr: { pr: `${p.owner}/${p.repo}#${p.number}`, author, mine: !!user && author.toLowerCase() === user } };
      }),
    })),
  };
}

/** Why a lane edit is refused while the Lanes feature is switched off. */
export const LANES_OFF = 'lanes are switched off (web.features.lanes)';

export const DISABLED_GROUPS = Object.freeze({
  enabled: false,
  host: null,
  intervalMinutes: null,
  running: false,
  updatedAt: null,
  lastRun: null,
  groups: [],
  lanes: [],
});

/**
 * @param deps
 *   cli          lib/fleet-cli.mjs instance (`groupRun`, `groupCached`)
 *   getFleet     () => Promise<fleet body> — a fresh merged fleet (`handleApi.buildFleet`)
 *   peekFleet    () => fleet body|null — the warm snapshot, if any (`handleApi.peekFleet`); the
 *                change check uses only this, so it never causes discovery on its own
 *   getPrs       () => Promise<`fleet prs --json` body|null> — this host's cached PR list, for
 *                the lane rules on pull requests (absent or failing: sessions carry no `pr`)
 *   self         this host's name (the `host` field of the response)
 *   lanes        the Lanes feature (`web.features.lanes`): false → the pass runs `--no-lanes` (no
 *                lane work, the stored lanes kept), the response has no lanes, lane edits are refused
 *   intervalMs   scheduled run period; checkMs: the "new sessions?" check period
 *   minGapMs     no change-triggered run sooner than this after the last run
 */
export function createGrouper({
  cli,
  getFleet,
  peekFleet = () => null,
  getPrs = null,
  self = 'local',
  lanes = true,
  intervalMs = 10 * 60 * 1000,
  initialDelayMs = 20 * 1000,
  checkMs = 60 * 1000,
  minGapMs = 2 * 60 * 1000,
  log = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  if (!cli || typeof cli.groupRun !== 'function') throw new TypeError('cli.groupRun must be a function');
  if (typeof getFleet !== 'function') throw new TypeError('getFleet must be a function');
  let report = null;
  let lastRun = null;
  let inFlight = null;
  let editing = null; // the last board edit (resolves when done, never rejects)
  let timer = null;
  let checker = null;
  let stopped = false;

  async function loadCached() {
    if (typeof cli.groupCached !== 'function') return;
    try {
      const r = await cli.groupCached(lanes ? {} : { lanes: false });
      if (!report) report = r;
      if (!lastRun && r?.lastRun) lastRun = { ...r.lastRun, reason: 'stored' };
    } catch (err) {
      log(`[grouping] no stored groups: ${err?.message ?? err}`);
    }
  }

  function runOnce(reason = 'manual', { refresh = false } = {}) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (editing) await editing; // the pass must start from the state an edit just wrote
      const at = now();
      try {
        let fleet = await getFleet();
        if (getPrs && lanes) {
          const prs = await Promise.resolve()
            .then(getPrs)
            .catch((err) => {
              log(`[grouping] no PR list for lanes: ${err?.message ?? err}`);
              return null;
            });
          fleet = withPrHints(fleet, prs);
        }
        const r = await cli.groupRun({ fleet, refresh, ...(lanes ? {} : { lanes: false }) });
        report = r;
        const s = r?.lastRun ?? {};
        lastRun = {
          at,
          ms: now() - at,
          ok: s.ok !== false,
          reason,
          mode: s.mode ?? 'noop',
          modelCalls: s.modelCalls ?? 0,
          classified: s.classified ?? 0,
          laned: s.laned ?? 0,
          ...(s.note ? { note: s.note } : {}),
          ...(s.error ? { error: s.error } : {}),
        };
        log(
          `[grouping] ${reason}: ${lastRun.mode}, ${lastRun.classified} classified, ${lastRun.modelCalls} model call(s), ` +
            `${(r?.groups ?? []).length} groups${lastRun.error ? ` (${lastRun.error})` : ''}`,
        );
      } catch (err) {
        lastRun = { at, ms: now() - at, ok: false, reason, mode: 'error', modelCalls: 0, classified: 0, error: err?.message ?? String(err) };
        log(`[grouping] ${reason} failed: ${lastRun.error}`);
      } finally {
        inFlight = null;
      }
      return response();
    })();
    return inFlight;
  }

  /**
   * A change made on the board (`cli.groupEdit`: rename a group, move a session). Waits for a
   * running pass — which would otherwise save over the edit — and edits run one at a time.
   * Resolves the response; throws the CLI's error (`refused: true` = bad id/label).
   */
  function edit(op) {
    if (typeof cli.groupEdit !== 'function') return Promise.reject(new Error('group edits are not available'));
    if (op.op === 'lane' && !lanes) return Promise.reject(Object.assign(new Error(LANES_OFF), { refused: true }));
    const job = (async () => {
      await editing;
      await inFlight;
      report = await cli.groupEdit(op);
      log(`[grouping] edit: ${op.op}`);
      return response();
    })();
    // Unpinned: the next pass places it again — run one soon rather than in up to 10 minutes.
    if (op.op === 'lane' && op.lane == null) job.then(() => runOnce('changes')).catch(() => {});
    editing = job.catch(() => {});
    return job;
  }

  /**
   * A pass that starts after now: after a running one when there is one (it may have read the
   * config before a change), else at once. Settings → Lanes runs it after a write.
   */
  function rerun(reason = 'changes') {
    return inFlight ? inFlight.then(() => runOnce(reason)) : runOnce(reason);
  }

  /** Run early when live sessions exist that no group has seen (cheap: no CLI call, no discovery). */
  async function checkChanges() {
    if (inFlight || !report) return false;
    if (lastRun && now() - lastRun.at < minGapMs) return false;
    const fleet = await Promise.resolve(peekFleet()).catch(() => null);
    if (!fleet) return false; // nobody is watching: the schedule will do
    const known = memberKeys(report);
    const unknown = [...liveKeys(fleet)].filter((k) => !known.has(k));
    if (unknown.length === 0) return false;
    await runOnce('changes');
    return true;
  }

  function schedule(delay) {
    if (stopped) return;
    clearTimer(timer);
    timer = setTimer(async () => {
      await runOnce('scheduled');
      schedule(intervalMs);
    }, delay);
    timer?.unref?.();
  }

  function scheduleCheck() {
    if (stopped || !checkMs) return;
    clearTimer(checker);
    checker = setTimer(async () => {
      await checkChanges().catch(() => {});
      scheduleCheck();
    }, checkMs);
    checker?.unref?.();
  }

  function response() {
    return {
      enabled: true,
      host: self,
      intervalMinutes: Math.round((intervalMs / 60000) * 100) / 100,
      running: Boolean(inFlight),
      updatedAt: report?.updatedAt ?? null,
      lastRun,
      groups: publicGroups(report),
      lanes: lanes ? publicLanes(report) : [],
      lanesEnabled: lanes,
    };
  }

  return {
    async start() {
      stopped = false;
      await loadCached();
      schedule(initialDelayMs);
      scheduleCheck();
    },
    stop() {
      stopped = true;
      clearTimer(timer);
      clearTimer(checker);
    },
    runOnce,
    rerun,
    edit,
    checkChanges,
    response,
    loadCached,
    get lastRun() {
      return lastRun;
    },
  };
}
