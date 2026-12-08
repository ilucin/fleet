// The inbox (plain: internal/features/inbox): one persistent to-do ledger of what waits on the
// user, kept on one host (config `inbox.host`; peers proxy /api/inbox there).
//
// Sources only report signals; the ledger (lib/ledger.mjs) keeps the items:
// - github      `fleet --local prs --json`: review requests, unseen @mentions, the user's PRs that
//               are approved, have changes requested or a failing CI
// - productive  `fleet --local tasks --json`: due / overdue tasks, tasks in progress touched lately
// - sessions    the merged fleet: sessions on any host waiting for the user's answer
// - slack       with a Slack user token (lib/inbox-slack.mjs): open conversations; new messages
//               from other people go to the steward
// Rules turn the first three into items, close them when their source stops reporting them and
// reopen them on new activity, all without a model. Everything else — Slack, mail, the calendar,
// what the user says — is the steward's (lib/inbox-steward.mjs): one resident Claude session that
// gets digests of what changed and keeps the ledger through the item routes.
//
// State (`<fleet state>/inbox.json`): the Slack poller's and the steward's own state.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MODEL_ID_RE } from './config.mjs';
import { createSlackPoller, emptySlackState } from './inbox-slack.mjs';
import { DEFAULT_MAIL_RULES, slackEventText, StewardError } from './inbox-steward.mjs';
import { createLedger, LedgerError, localDate } from './ledger.mjs';

export { localDate };
/** A Productive task in progress counts while touched within this long. */
export const RECENT_TASK_MS = 3 * 24 * 3600 * 1000;
/** A review is a quick win up to this many changed lines in this many files. */
export const QUICK_PR_LINES = 150;
export const QUICK_PR_FILES = 6;

/** The knobs Settings → Inbox shows and may change. */
export const SETTING_KEYS = ['workHours', 'workDays', 'language', 'slackMinutes', 'slackRules', 'comms', 'scanMinutes', 'scanRules', 'stewardModel', 'digestMinutes', 'digestMinutesOff'];
export const MAX_SCAN_RULES = 8000;

/** §inbox.settings-route: the knobs the UI may change, checked. → { ok: {…} } or { error }. Pure. */
export function checkInboxSettings(body) {
  const out = {};
  const minutes = (key, lo, hi) => {
    if (body?.[key] == null) return null;
    const n = Number(body[key]);
    if (!Number.isInteger(n) || n < lo || n > hi) return `${key} must be a whole number of minutes, ${lo}–${hi}`;
    out[key] = n;
    return null;
  };
  for (const [k, lo, hi] of [['scanMinutes', 15, 1440], ['slackMinutes', 1, 120], ['digestMinutes', 1, 120], ['digestMinutesOff', 5, 1440]]) {
    const e = minutes(k, lo, hi);
    if (e) return { error: e };
  }
  if (body?.workHours != null) {
    const h = body.workHours;
    if (!Array.isArray(h) || h.length !== 2 || !h.every((x) => Number.isInteger(x) && x >= 0 && x <= 24) || h[0] >= h[1]) {
      return { error: 'workHours must be [from, to] hours, 0–24, from < to' };
    }
    out.workHours = h;
  }
  if (body?.workDays != null) {
    const d = body.workDays;
    if (!Array.isArray(d) || !d.length || !d.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) return { error: 'workDays must be weekdays 0–6 (0 = Sunday), at least one' };
    out.workDays = [...new Set(d)].sort();
  }
  if (body?.stewardModel != null) {
    if (typeof body.stewardModel !== 'string' || !MODEL_ID_RE.test(body.stewardModel)) return { error: 'stewardModel must be a model id (e.g. haiku, sonnet, opus)' };
    out.stewardModel = body.stewardModel;
  }
  if (body?.comms != null) {
    if (typeof body.comms !== 'boolean') return { error: 'comms must be true or false' };
    out.comms = body.comms;
  }
  if (body?.language != null) {
    if (typeof body.language !== 'string' || !body.language.trim() || body.language.trim().length > 40) return { error: 'language must be a short name, e.g. English' };
    out.language = body.language.trim();
  }
  for (const key of ['slackRules', 'scanRules']) {
    if (!body || !(key in body)) continue;
    const r = body[key] == null ? '' : body[key];
    if (typeof r !== 'string' || r.length > MAX_SCAN_RULES) return { error: `${key} must be text, at most ${MAX_SCAN_RULES} characters` };
    out[key] = r.trim() && !(key === 'scanRules' && r.trim() === DEFAULT_MAIL_RULES) ? r.trim() : null;
  }
  if (!Object.keys(out).length) return { error: `nothing to change (${SETTING_KEYS.join(', ')})` };
  return { ok: out };
}

// ------------------------------------------------------------------ items from each source

const fileCount = (n) => `${n} file${n === 1 ? '' : 's'}`;

/** `fleet prs --json` → signals (§inbox.pr-items). Pure. */
export function prItems(body) {
  const out = [];
  for (const p of body?.prs ?? []) {
    const meta = {
      repo: `${p.owner}/${p.repo}`,
      number: p.number,
      size: p.size,
      additions: p.additions,
      deletions: p.deletions,
      checks: p.checks ?? null,
      draft: Boolean(p.draft),
    };
    const base = { ref: `pr:${p.url}`, source: 'github', title: p.title, url: p.url, href: null, at: p.updatedAt, meta };
    const failing = p.checks === 'failure' || p.checks === 'error';
    if (p.column === 'unseenMentions' && p.mention) {
      out.push({
        ...base,
        kind: 'mention',
        effort: 'quick',
        from: p.mention.author,
        ask: `@mention: ${p.mention.excerpt}`,
        url: p.mention.url || p.url,
        at: p.mention.at,
      });
    } else if (p.column === 'waitingOnMe') {
      const lines = (p.additions ?? 0) + (p.deletions ?? 0);
      const quick = !p.draft && lines <= QUICK_PR_LINES && (p.changedFiles ?? 0) <= QUICK_PR_FILES;
      out.push({
        ...base,
        kind: 'review',
        effort: quick ? 'quick' : p.size === 'L' || p.size === 'XL' ? 'deep' : 'medium',
        from: p.author,
        ask: `Review · +${p.additions} −${p.deletions} in ${fileCount(p.changedFiles ?? 0)}`,
      });
    } else if (p.column === 'readyToMergeMine') {
      out.push({
        ...base,
        kind: 'myPr',
        effort: failing ? 'medium' : 'quick',
        from: null,
        ask: failing ? 'Approved, but CI is failing' : 'Approved — merge it',
      });
    } else if (p.column === 'reviewMine' && (p.reviewDecision === 'changesRequested' || failing)) {
      out.push({
        ...base,
        kind: 'myPr',
        effort: 'medium',
        from: null,
        ask: p.reviewDecision === 'changesRequested' ? 'Changes requested' : 'CI is failing',
      });
    }
  }
  return out;
}


/** `fleet tasks --json` → signals (§inbox.task-items). Pure. */
export function taskItems(body, now = Date.now()) {
  const out = [];
  const today = localDate(now);
  for (const t of body?.tasks ?? []) {
    const due = t.dueDate ?? null;
    const overdue = Boolean(due && due < today);
    const touched = t.lastActivityAt ?? t.updatedAt ?? 0;
    const base = {
      ref: `task:${t.id}`,
      source: 'productive',
      kind: 'task',
      title: t.title,
      url: t.url,
      href: null,
      from: null,
      effort: null,
      at: touched,
      meta: { project: t.project?.name, due, overdue, status: t.status?.name },
    };
    if (t.column === 'due') {
      out.push({ ...base, ask: `${overdue ? 'Overdue' : 'Due'} ${due === today ? 'today' : due} · ${t.status?.name ?? ''}`.trim() });
    } else if (t.column === 'inProgress' && now - touched <= RECENT_TASK_MS) {
      out.push({ ...base, ask: t.status?.name ?? 'In progress' });
    }
  }
  return out;
}

/**
 * The merged `/api/fleet` body → sessions waiting for an answer, any host but a shared one
 * (§inbox.session-items). `linked`: `host/sessionId` of sessions an open item follows. Pure.
 */
export function sessionItems(fleetBody, linked = new Set()) {
  const out = [];
  for (const h of fleetBody?.hosts ?? []) {
    if (h?.shared === true) continue; // a shared shed's sessions are not the user's to answer
    if (h?.ok === false) continue;
    for (const s of h?.sessions ?? []) {
      if (s?.status !== 'waiting' || s.operator || s.steward || !s.session_id) continue;
      const host = s.host || h.name;
      if (linked.has(`${host}/${s.session_id}`)) continue;
      out.push({
        ref: `session:${host}/${s.session_id}`,
        source: 'session',
        kind: 'session',
        effort: 'quick',
        title: s.display_title || s.name || s.title || s.session_id.slice(0, 8),
        ask: s.waiting_for ? `Waiting: ${s.waiting_for}` : 'Waiting for your answer',
        url: null,
        href: `#/s/${encodeURIComponent(host)}/${encodeURIComponent(s.session_id)}`,
        from: null,
        at: s.updated_at ?? 0,
        meta: { host, sessionId: s.session_id },
      });
    }
  }
  return out;
}


// ------------------------------------------------------------------ state

export function loadState(file) {
  const empty = { slack: emptySlackState(), steward: {} };
  if (!file) return empty;
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { slack: { ...emptySlackState(), ...(s.slack ?? {}) }, steward: s.steward ?? {} };
  } catch {
    return empty;
  }
}

function saveState(file, state) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ slack: state.slack, steward: state.steward })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}


// ------------------------------------------------------------------ tokens

/** What Settings says when the inbox host has no token for any source. */
export const INBOX_TOKEN_HINT = 'a token for at least one source: FLEET_INBOX_SLACK_TOKEN (a Slack user token, env or Keychain), a Productive API token (tasks.token, tasks.keychain, tasks.tokenFile or $PRODUCTIVE_API_TOKEN), or a GitHub login (gh auth login)';

/**
 * Which of the inbox's token sources this host has: `{ slack, productive, github }` booleans. The
 * inbox runs only with at least one (the sessions source alone is not a reason to run it).
 *   slackToken   the Slack user token or null (already looked up)
 *   tasks        config `tasks` ({ token?, keychain?, tokenFile? }), as the CLI reads it for `fleet tasks`
 *   readFile     async (path) => text (for tasks.tokenFile; `~/` is the home)
 *   keychain     async (service) => secret | null (env first, then the Keychain: createKeySource)
 *   gh           async (args) => { stdout } (rejects without a login)
 */
/** A token file's text; `~/` is the home. */
async function defaultReadToken(p) {
  return fs.promises.readFile(p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p, 'utf8');
}

export async function inboxTokens({ env = process.env, slackToken = null, tasks = null, keychain = async () => null, readFile = defaultReadToken, gh = null } = {}) {
  const productive = Boolean(
    env.FLEET_PRODUCTIVE_TOKEN?.trim() ||
      (typeof tasks?.token === 'string' && tasks.token.trim()) ||
      (typeof tasks?.keychain === 'string' && tasks.keychain.trim() && (await keychain(tasks.keychain.trim()))) ||
      (typeof tasks?.tokenFile === 'string' && tasks.tokenFile.trim() && (await readFile(tasks.tokenFile.trim()).then((t) => t.trim(), () => ''))) ||
      env.PRODUCTIVE_API_TOKEN?.trim(),
  );
  let github = Boolean(env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim());
  if (!github && gh) {
    try {
      github = Boolean((await gh(['auth', 'token'])).stdout?.trim());
    } catch {
      /* no gh login */
    }
  }
  return { slack: Boolean(slackToken), productive, github };
}

/** Has at least one source a token? */
export const hasInboxToken = (t) => Boolean(t && (t.slack || t.productive || t.github));

// ------------------------------------------------------------------ the inbox

export class InboxError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** §inbox.item-spawn: the first prompt of a session started for an item. Pure. */
export function itemPrompt(item, prompt = '') {
  const ev = item.evidence.map((e) => e.url || e.title || e.ref).filter(Boolean);
  const extra = typeof prompt === 'string' ? prompt.trim() : '';
  return `Inbox item #${item.id} “${item.title}”${item.why ? `: ${item.why}` : ''}.${ev.length ? ` Evidence: ${ev.join('; ')}.` : ''} When you are done, run fleet done --note "<what you did>".${extra ? ` ${extra}` : ''}`;
}

const label = (it) => `#${it.id} “${it.title}”`;
const HORIZON_WORDS = { today: 'today', tomorrow: 'tomorrow', week: 'this week', later: 'later' };

/**
 * deps:
 *   settings     config.inbox (changed in place by the settings route)
 *   cli          lib/fleet-cli.mjs — prs(), tasks()
 *   getFleet     () => Promise<the merged /api/fleet body>
 *   slackApi     (method, params) => body with the user's Slack token, or null (no Slack source)
 *   file         the state file (null: none)
 *   ledgerFile   the SQLite ledger (null: in memory)
 *   makeSteward  ({ state, save }) => lib/inbox-steward.mjs steward, or null (none)
 *   passMs       how often the sources are read
 */
export function createInbox({
  settings,
  cli,
  getFleet,
  slackApi = null,
  file = null,
  ledgerFile = null,
  makeSteward = null,
  passMs = 2 * 60 * 1000,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
}) {
  const state = loadState(file);
  const persist = () => {
    try {
      saveState(file, state);
    } catch (err) {
      log(`[inbox] cannot save ${file}: ${err.message}`);
    }
  };
  let ledger = null;
  let ledgerError = null;
  try {
    ledger = createLedger({ file: ledgerFile ?? ':memory:', now });
  } catch (err) {
    ledgerError = err.message;
    log(`[inbox] ${err.message}`);
  }
  const steward = makeSteward ? makeSteward({ state: state.steward, save: persist }) : null;
  const sources = {
    github: { at: null, ok: true, error: null, count: 0 },
    productive: { at: null, ok: true, error: null, count: 0 },
    sessions: { at: null, ok: true, error: null, count: 0 },
  };
  const slack = slackApi ? createSlackPoller({ api: slackApi, state: state.slack, now, log }) : null;
  if (slack) sources.slack = { at: state.slack.at, ok: true, error: null, count: 0 };
  let slackPolling = null;
  let updatedAt = null;
  let timer = null;
  let passing = null;

  const tell = (events) => {
    if (!steward) return;
    for (const e of events) steward.add(e.kind, e.text);
  };

  async function readSource(name, fn) {
    const src = sources[name];
    try {
      const list = await fn();
      Object.assign(src, { at: now(), ok: true, error: null, count: list.length });
      return list;
    } catch (err) {
      Object.assign(src, { ok: false, error: String(err?.message ?? err).slice(0, 300) });
      return null;
    }
  }

  async function pass({ refresh = false } = {}) {
    if (passing) return passing;
    passing = (async () => {
      if (!ledger) return;
      ledger.newDay();
      let fleetBody = null;
      const [prs, tasks] = await Promise.all([
        settings.github === false ? [] : readSource('github', async () => prItems(await cli.prs({ refresh }))),
        readSource('productive', async () => taskItems(await cli.tasks({ refresh }), now())),
        (async () => {
          try {
            fleetBody = await getFleet();
          } catch (err) {
            Object.assign(sources.sessions, { ok: false, error: String(err?.message ?? err).slice(0, 300) });
          }
        })(),
      ]);
      let linked = new Set();
      if (fleetBody) {
        const f = ledger.followSessions(fleetBody);
        linked = f.linked;
        tell(f.events);
      }
      const sessions = fleetBody ? await readSource('sessions', async () => sessionItems(fleetBody, linked)) : null;
      if (prs && settings.github !== false) tell(ledger.applySignals('github', prs).events);
      if (tasks) tell(ledger.applySignals('productive', tasks).events);
      if (sessions) tell(ledger.applySignals('session', sessions).events);
      updatedAt = now();
      if (slack && (slackDue(now()) || refresh)) pollSlack();
      await tickSteward({ force: refresh });
    })()
      .catch((err) => log(`[inbox] pass failed: ${err?.message ?? err}`))
      .finally(() => {
        passing = null;
      });
    return passing;
  }

  async function tickSteward(opts) {
    if (!steward) return;
    try {
      await steward.tick(opts);
    } catch (err) {
      log(`[inbox] steward: ${err?.message ?? err}`);
    }
  }

  function slackDue(t) {
    if (!slack || slackPolling) return false;
    const every = (settings.slackMinutes ?? 2) * 60 * 1000;
    return !state.slack.at || t - state.slack.at >= every - passMs / 2;
  }

  /** §inbox.slack-when: the Slack poller in the background. */
  function pollSlack() {
    if (slackPolling) return slackPolling;
    const started = now();
    slackPolling = (async () => {
      try {
        const r = await slack.poll();
        Object.assign(sources.slack, { at: started, ok: true, error: r.errors ? `${r.errors} conversation(s) could not be read` : null, count: r.signals.length });
        tell(ledger.applySignals('slack', r.signals, { slackNotes: r.closed }).events);
        // Only each conversation's newest snapshot waits for the steward; a closed one is dropped.
        for (const ref of Object.keys(r.closed ?? {})) steward?.drop?.(ref);
        for (const conv of r.fresh) steward?.add('slack', slackEventText(conv), conv.ref);
      } catch (err) {
        Object.assign(sources.slack, { ok: false, error: String(err?.message ?? err).slice(0, 300) });
        log(`[inbox] slack poll failed: ${sources.slack.error}`);
      } finally {
        persist();
        slackPolling = null;
      }
      await tickSteward();
    })();
    return slackPolling;
  }

  function schedule() {
    timer = setTimer(async () => {
      await pass();
      if (timer) schedule();
    }, passMs);
    timer?.unref?.();
  }

  async function response() {
    const t = now();
    const settingsOut = { ...Object.fromEntries(SETTING_KEYS.map((k) => [k, settings[k] ?? null])), defaultScanRules: DEFAULT_MAIL_RULES };
    if (!ledger) return { enabled: true, host: settings.host, error: ledgerError, updatedAt, settings: settingsOut, sources, steward: null, items: [], closed: [], plan: null, calendar: null };
    return {
      enabled: true,
      host: settings.host,
      updatedAt: updatedAt ?? t,
      settings: settingsOut,
      sources,
      steward: steward ? await steward.response() : null,
      items: ledger.openItems(),
      closed: ledger.closedToday(),
      plan: ledger.plan(settings.workHours),
      calendar: ledger.calendar(),
    };
  }

  function need() {
    if (!ledger) throw new InboxError(ledgerError ?? 'the inbox ledger is not open', 500);
    return ledger;
  }

  /** Ledger errors → InboxError with their status. */
  function wrap(fn) {
    try {
      return fn();
    } catch (err) {
      if (err instanceof LedgerError || err instanceof StewardError) throw new InboxError(err.message, err.status);
      throw err;
    }
  }

  const byUser = (body) => (body?.by ?? 'user') === 'user';

  return {
    start() {
      if (timer) return;
      timer = true;
      steward?.prepare?.().catch((err) => log(`[inbox] steward workspace: ${err?.message ?? err}`));
      pass();
      schedule();
    },
    stop() {
      if (timer && timer !== true) clearTimer(timer);
      timer = null;
    },
    response,
    stamp: (host) => (steward ? steward.stamp(host) : host),
    isSteward: (row) => steward?.isSteward(row) ?? false,
    /** §inbox.routes: refresh. */
    async refresh() {
      await pass({ refresh: true });
      return response();
    },
    createItem(body) {
      return wrap(() => {
        const item = need().create(body ?? {});
        if (byUser(body)) tell([{ kind: 'user', text: `You added ${label(item)} (${HORIZON_WORDS[item.horizon]})` }]);
        return item;
      });
    },
    updateItem(id, body) {
      return wrap(() => {
        const before = need().get(id);
        const item = ledger.update(id, body ?? {});
        if (byUser(body) && before) {
          const op = ledger.latestChange(id)?.op;
          if (op && op !== 'update') tell([{ kind: 'user', text: `You ${{ accept: 'accepted', drop: 'dropped', close: 'closed', reopen: 'reopened' }[op] ?? op} ${label(item)}` }]);
          else if (before.horizon !== item.horizon) tell([{ kind: 'user', text: `You moved ${label(item)} to ${HORIZON_WORDS[item.horizon]}` }]);
        }
        return item;
      });
    },
    moveItem(id, body) {
      return wrap(() => {
        const before = need().get(id);
        const item = ledger.move(id, { horizon: body?.horizon, before: body?.before ?? null, by: body?.by ?? 'user' });
        if (byUser(body) && before && before.horizon !== item.horizon) tell([{ kind: 'user', text: `You moved ${label(item)} to ${HORIZON_WORDS[item.horizon]}` }]);
        return item;
      });
    },
    mergeItem(id, body) {
      return wrap(() => {
        const a = need().get(id);
        const item = ledger.merge(id, { into: body?.into, by: body?.by ?? 'user', note: body?.note ?? null });
        if (byUser(body) && a) tell([{ kind: 'user', text: `You merged ${label(a)} into ${label(item)}` }]);
        return item;
      });
    },
    /** §inbox.dismiss */
    dismiss(id) {
      return wrap(() => {
        const it = need().get(id);
        if (!it) throw new InboxError(`no inbox item #${id}`, 404);
        return this.updateItem(id, { state: it.state === 'proposed' ? 'dropped' : 'done' });
      });
    },
    /** §inbox.undo */
    undo(changeId) {
      return wrap(() => {
        const r = need().undo(changeId);
        if (r.undone.actor === 'steward') tell([{ kind: 'user', text: `You undid the steward's ${r.undone.op} of ${label(r.item)}` }]);
        return r.item;
      });
    },
    changes(opts) {
      return wrap(() => need().changes(opts));
    },
    /** §inbox.item-spawn: `spawn(prompt)` starts the session → the spawn answer. */
    async spawnItem(id, prompt, spawn) {
      const it = wrap(() => need().get(id));
      if (!it) throw new InboxError(`no inbox item #${id}`, 404);
      if (it.state !== 'open') throw new InboxError(`item #${id} is ${it.state}; only an open item gets a session`, 409);
      const answer = await spawn(itemPrompt(it, prompt));
      const item = wrap(() => ledger.linkSession(id, { host: answer.host, tmuxSession: answer.tmuxSession }));
      return { item, spawn: answer };
    },
    setCalendar(body) {
      wrap(() => need().setCalendar(body));
    },
    async say(text) {
      if (!steward) throw new InboxError('the steward is not running', 409);
      try {
        return await steward.say(text);
      } catch (err) {
        if (err instanceof StewardError) throw new InboxError(err.message, err.status);
        throw err;
      }
    },
    async restartSteward() {
      if (!steward) throw new InboxError('the steward is not available on this server', 501);
      await steward.restart();
      return response();
    },
    /** New knobs (checked by checkInboxSettings), in effect at once. */
    async updateSettings(patch) {
      Object.assign(settings, patch);
      steward?.prepare?.().catch(() => {});
      return response();
    },
    status() {
      return { enabled: true, items: ledger ? ledger.count() : 0, steward: steward ? 'on' : null };
    },
    // Tests.
    pass,
    pollSlack,
    ledger: () => ledger,
  };
}
