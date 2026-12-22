#!/usr/bin/env node
// fleet-web — zero-dependency server for the fleet HTTP API + the bundled PWA.
// Config: the shared fleet config ($FLEET_CONFIG or ~/.config/fleet/config.json).
// See docs/architecture.md (overview) and plain/ (behaviour).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_VOICE_FAILED_DIR, configPath, createSlackSettingsReloader, createSpawnSettingsReloader, expandHome, fleetStateDir, loadConfig, ensurePath, ensureUtf8Locale, noSpawnMessage, resolveBinary } from './lib/config.mjs';
import { createPrStates } from './lib/pr-state.mjs';
import { run } from './lib/run.mjs';
import { createFleetCli } from './lib/fleet-cli.mjs';
import { createFocus } from './lib/focus.mjs';
import { createFleet } from './lib/fleet.mjs';
import { createBackend } from './lib/backends.mjs';
import { createTranscriptReader, locateTranscript } from './lib/transcript.mjs';
import { createSpawner } from './lib/spawn.mjs';
import { createKiller } from './lib/kill.mjs';
import { createAutoNamer, createSpawnNamer } from './lib/autoname.mjs';
import { createTitleStore } from './lib/titles.mjs';
import { createGrouper } from './lib/grouping.mjs';
import { bufferBody, createUploader } from './lib/uploads.mjs';
import { ELEVENLABS_KEY_NAME, SPEECH_KEY_NAME, createKeySource, createSpeaker, createTranscriber } from './lib/transcribe.mjs';
import { createOperator } from './lib/operator.mjs';
import { createCompleter } from './lib/complete.mjs';
import { createDiffer } from './lib/diff.mjs';
import { createReviewPrs } from './lib/review-prs.mjs';
import { createReviews } from './lib/reviews.mjs';
import { createSpecMapAnnotations } from './lib/spec-map-annotations.mjs';
import { createAsks } from './lib/asks.mjs';
import { createPrNotes } from './lib/pr-notes.mjs';
import { createFiles } from './lib/files.mjs';
import { createNotes } from './lib/notes.mjs';
import { createSpawnDirsEditor } from './lib/spawn-dirs.mjs';
import { createArchitectures } from './lib/architectures.mjs';
import { createArchTalks } from './lib/arch-talk.mjs';
import { createRepos } from './lib/repos.mjs';
import { createJobs } from './lib/jobs.mjs';
import { createTouchedIndex } from './lib/touched.mjs';
import { createBriefExtractor } from './lib/brief-extract.mjs';
import { createBeads } from './lib/beads.mjs';
import { createBriefStore, createBriefs, createClaudeAsk, gitInfo } from './lib/briefs.mjs';
import { createStacks } from './lib/stacks.mjs';
import { createInbox, hasInboxToken, INBOX_TOKEN_HINT, inboxTokens } from './lib/inbox.mjs';
import { createSteward, STEWARD_NAME } from './lib/inbox-steward.mjs';
import { SLACK_USER_TOKEN_NAME } from './lib/inbox-slack.mjs';
import { createPromptQueue } from './lib/queue.mjs';
import { TOKEN_NAMES, createSlackApi, createSlackBridge, createSlackDownload, createSocketClient } from './lib/slack.mjs';
import { SHARED_APP, SHARED_TOKEN_NAMES, createSharedRouter } from './lib/slack-shared.mjs';
import { createVerandaBridge, createVerandaClient } from './lib/veranda.mjs';
import { createGithubBridge } from './lib/github.mjs';
import { createProductiveApi, createProductiveBridge } from './lib/productive.mjs';
import { createProductiveChatBridge, createRuntimeApi, createRuntimeTokenStore } from './lib/productive-chat.mjs';
import { fetchPeerHost, proxyToPeer, setPeerConnects, setPeerProxies, setPeerTokens, streamToPeer } from './lib/peers.mjs';
import { createRelay } from './lib/relay.mjs';
import { createDormant } from './lib/dormant.mjs';
import { BUSY_MARK, createLoadAlerts, createLoadMonitor, readOrphanBrowsers, readProcessUse } from './lib/load.mjs';
import { RELIEF_RESUME_PROMPT, createRelief } from './lib/relief.mjs';
import { createUsageAlerts } from './lib/usage.mjs';
import { createMemos } from './lib/memos.mjs';
import { createMeetings } from './lib/meetings.mjs';
import { createLive } from './lib/live.mjs';
import { createApi } from './lib/api.mjs';
import { createHttpServer } from './lib/app.mjs';
import { createCodeProxy, findCodeCli } from './lib/code.mjs';
import { featureOn } from './lib/features.mjs';
import { createRequestGuard, listenAddresses, loopbackFor, machineNames } from './lib/guard.mjs';
import { createAuth, createSecret, MIN_PASSWORD_LENGTH, MIN_TOKEN_LENGTH } from './lib/auth.mjs';
import { createSetup } from './lib/setup.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NAME = 'fleet-web';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
// The commit this checkout runs (Settings → Hosts compares the hosts'), read once at start.
const BUILD = (() => {
  try {
    const [commit, committedAt] = execFileSync('git', ['-C', ROOT, 'log', '-1', '--format=%h%n%cI'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n');
    return commit ? { commit, committedAt: committedAt || null } : null;
  } catch {
    return null;
  }
})();

const log = (line) => process.stdout.write(`${line}\n`);
const logError = (err, context = '') =>
  process.stderr.write(`[error]${context ? ` ${context}` : ''} ${err?.stack ?? String(err)}\n`);

ensurePath(process.env);
ensureUtf8Locale(process.env);

let config;
try {
  config = loadConfig({ env: process.env, webRoot: ROOT, log: console });
} catch (err) {
  process.stderr.write(`[fleet-web] ${err.message}\n`);
  process.exit(2);
}

setPeerProxies(config.peerProxies);
setPeerConnects(config.peerConnects);

const cli = createFleetCli({ run, bin: config.fleetBin });
// Optional features that gate background work here (lib/features.mjs; absent = on). Slack and
// GitHub connections, the stacks sync and the inbox's PRs are also normalized off in the config.
const githubOn = featureOn(config.features, 'github');
const archOn = featureOn(config.features, 'architectures');
// Host load (opt-in `resources.enabled`): sampled here, written where the CLI reads it. Off: a
// state file a previous run left is removed, so nothing holds spawns on a stale verdict.
const loadFile = path.join(fleetStateDir(process.env), 'load.json');
// Always sampling (Settings → Host load shows it); it holds spawns and writes the file only while on.
// It counts this host's working sessions (the `maxBusy` cap) and, while critical, has `relief`
// deactivate sessions (lib/relief.mjs; made below, once what it needs exists).
const loadMonitor = createLoadMonitor({
  settings: config.resources,
  self: config.self,
  file: loadFile,
  run,
  sessions: () => fleet.localSessions(),
  relief: { check: (v) => relief.check(v), recover: (v) => relief.recover(v), recent: () => relief.recent() },
  log,
});
/** A failed spawn POST → an Error that keeps `overloaded` (the host holds new sessions). */
const spawnFailure = (r, fallback) => Object.assign(new Error(r.body?.error ?? fallback), { status: r.status, overloaded: r.body?.overloaded === true });
const fleet = createFleet({ cli, self: config.self, ttlMs: 2000 });
const backend = createBackend({ run, tmux: config.tmux });
const autoNamer = createAutoNamer({
  cli,
  intervalMs: config.autoName.intervalMinutes * 60 * 1000,
  log,
});
// After an unnamed spawn with a first prompt: name that one session once it has replied.
const spawnNamer = config.autoName.enabled
  ? createSpawnNamer({
      cli,
      listSessions: async () => {
        const host = await fleet.localHost({ force: true });
        return host.ok ? host.sessions : [];
      },
      log,
    })
  : null;
const uploader = createUploader({
  dir: config.uploads.dir,
  maxBytes: config.uploads.maxMB * 1024 * 1024,
  retentionDays: config.uploads.retentionDays,
  log,
});
// Only the grouping host runs the pass; the fleet accessors are bound once the API exists.
let fleetAccess = null;
const grouper = config.grouping.enabled
  ? createGrouper({
      cli,
      getFleet: () => fleetAccess.buildFleet(),
      peekFleet: () => fleetAccess.peekFleet(),
      // Cached (`fleet prs` refreshes on its own schedule): never a GitHub round-trip per pass.
      // GitHub switched off: no PR list at all (no PR hints, the `pr` lane rules never match).
      getPrs: githubOn ? () => cli.prs({ refresh: false, timeoutMs: 20 * 1000 }) : null,
      self: config.self,
      // web.features.lanes: false → no lane work in the pass, no lanes served (the stored ones kept).
      lanes: featureOn(config.features, 'lanes'),
      intervalMs: config.grouping.intervalMinutes * 60 * 1000,
      log,
    })
  : null;
const ghBin = resolveBinary('gh');
const claudeBin = resolveBinary('claude', { extraDirs: [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local')] });
// Session briefs: GET/PUT always work; background generation only with web.briefs.enabled.
// What a session made, read from its transcript: the briefs' resources and the session's beads.
const briefExtractor = createBriefExtractor({ locate: (cwd, id) => locateTranscript(cwd, id) });
const briefs = createBriefs({
  settings: config.briefs,
  self: config.self,
  store: createBriefStore({ dir: config.briefs.dir }),
  extractor: briefExtractor,
  listSessions: async () => {
    const host = await fleet.localHost();
    return host.ok ? host.sessions : null;
  },
  ask: createClaudeAsk({ bin: claudeBin, run }),
  git: (cwd) => gitInfo(cwd, { run }),
  // GitHub switched off: no PR states (no gh call when a brief is read).
  prStates: githubOn ? createPrStates({ gh: (args, opts) => run(ghBin, args, opts) }) : null,
  titles: createTitleStore(),
  log,
});
// Session stacks: the routes always work (the CLI owns the files); the background membership
// sync runs every web.stacks.syncMinutes while a session is in a stack (FLEET_WEB_STACKS=0: off).
const stacks = createStacks({
  cli,
  self: config.self,
  listSessions: async () => {
    const host = await fleet.localHost({ force: true });
    if (!host.ok) throw new Error(host.error);
    return host.sessions;
  },
  gateSessions: async () => {
    const host = await fleet.localHost();
    return host.ok ? host.sessions : null;
  },
  syncEnabled: config.stacks.sync,
  syncIntervalMs: config.stacks.syncMinutes * 60 * 1000,
  log,
});
// Inbox: the persistent to-do ledger, run by the `inbox.host` server only (the others proxy to it).
// Its Slack poller reads Slack as the user (FLEET_INBOX_SLACK_TOKEN, env or Keychain) — only when
// the token is there at start; without it the steward reads no Slack but what it is told.
// It runs only with a token for at least one source (Slack, Productive, GitHub): without one,
// its page in Settings says what it needs.
const inboxSlackToken = config.inbox.enabled ? await createKeySource({ name: SLACK_USER_TOKEN_NAME, run })() : null;
const inboxSlackApi = inboxSlackToken ? createSlackApi({ getToken: async () => inboxSlackToken }) : null;
const inboxTokenSources = config.inbox.enabled
  ? await inboxTokens({
      slackToken: inboxSlackToken,
      tasks: config.inbox.tasks,
      keychain: (name) => createKeySource({ name, run })(),
      // GitHub switched off: the inbox reads no PRs, so a gh login is no source for it.
      gh: githubOn ? (args) => run(ghBin, args, { timeout: 10_000 }) : null,
    })
  : null;
if (inboxTokenSources && !githubOn) inboxTokenSources.github = false;
if (config.inbox.enabled && !hasInboxToken(inboxTokenSources)) log(`[fleet-web] inbox off: no token (needs ${INBOX_TOKEN_HINT})`);
// A linked session (Slack, Veranda) may run on any host: a peer is asked, and typed into, through
// its web server.
async function linkedSessions(host) {
  if (!host || host === config.self) {
    const local = await fleet.localHost({ force: true });
    return local.ok ? local.sessions : null;
  }
  const peerUrl = config.peers[host];
  if (!peerUrl) return null;
  const h = await fetchPeerHost(host, peerUrl, { timeoutMs: 8000 });
  return h.ok ? h.sessions : null;
}
async function sendToLinked(session, text, host) {
  if (!host || host === config.self) return backend.send(session, text);
  const peerUrl = config.peers[host];
  if (!peerUrl) throw new Error(`${host} is not a peer with a web url`);
  const r = await proxyToPeer(peerUrl, {
    method: 'POST',
    pathname: `/api/hosts/${encodeURIComponent(host)}/sessions/${encodeURIComponent(session.session_id)}/send`,
    body: JSON.stringify({ text }),
    timeoutMs: 15000,
  });
  if (r.status !== 200) throw new Error(r.body?.error ?? `HTTP ${r.status} from ${host}`);
}
// Store a file (a Veranda guest's) on a linked session's host, as the web UI's uploads do:
// that host's uploads dir, `<day>/<random>-<name>`. → { path }.
async function saveFileOnLinked(host, name, bytes) {
  if (!host || host === config.self) return uploader.store(bufferBody(bytes), name);
  const peerUrl = config.peers[host];
  if (!peerUrl) throw new Error(`${host} is not a peer with a web url`);
  const r = await streamToPeer(peerUrl, {
    method: 'POST',
    pathname: `/api/hosts/${encodeURIComponent(host)}/uploads`,
    search: `name=${encodeURIComponent(name)}`,
    req: bufferBody(bytes),
    timeoutMs: 120000,
  });
  if (r.status !== 200) throw new Error(r.body?.error ?? `HTTP ${r.status} from ${host}`);
  return r.body;
}
/** A sleep its host held back (`ifIdle`: the session is busy, runs background work or waits on a wake-up of its own). */
class SleepHeld extends Error {
  constructor(held) {
    super(`stays awake: ${held}`);
    this.held = held;
  }
}
// Put a linked session to sleep on its host (every connection's `keep`) — only when nothing waits
// on it: otherwise it throws SleepHeld (`held`), and the bridge counts the session as active.
async function sleepLinked(sessionId, host, { reason = 'asleep', note = null } = {}) {
  if (!host || host === config.self) {
    const r = await cli.sleep({ target: sessionId, ifIdle: true, reason, note });
    if (r?.held) throw new SleepHeld(r.held);
    return r;
  }
  const peerUrl = config.peers[host];
  if (!peerUrl) throw new Error(`${host} is not a peer with a web url`);
  const r = await proxyToPeer(peerUrl, {
    method: 'POST',
    pathname: `/api/hosts/${encodeURIComponent(host)}/sessions/${encodeURIComponent(sessionId)}/sleep`,
    body: JSON.stringify({ ifIdle: true, reason, ...(note ? { note } : {}) }),
    timeoutMs: 45000,
  });
  if (r.status === 409 && r.body?.held) throw new SleepHeld(r.body.held);
  if (r.status !== 200) throw new Error(r.body?.error ?? `HTTP ${r.status} from ${host}`);
  return r.body;
}
// Close a linked session for good on its host (a connection's work is over: its PR merged),
// recorded as `auto` with `note` — it shows under Closed, not Paused.
async function closeLinked(sessionId, host, note = null) {
  const r = await proxyToPeer(host && host !== config.self ? config.peers[host] : (() => {
    const loopback = loopbackFor(config.bind);
    return `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}`;
  })(), {
    method: 'POST',
    pathname: `/api/hosts/${encodeURIComponent(host || config.self)}/sessions/${encodeURIComponent(sessionId)}/kill`,
    body: JSON.stringify({ reason: 'auto', ...(note ? { note } : {}) }),
    timeoutMs: 45000,
  });
  if (r.status !== 200) throw new Error(r.body?.error ?? `HTTP ${r.status} from ${host || config.self}`);
  return r.body;
}
/**
 * A restore the host refused because it is under heavy load: `overloaded`, so a bridge waits
 * instead of giving up. One the owner closed (exit 4 / 409 `closedByYou`): `closedByYou`, so the
 * bridge ends the connection instead of bringing it back or starting a new session.
 */
const restoreFailure = (err) => {
  if (err && (err.overloaded || String(err.message ?? '').includes(BUSY_MARK))) err.overloaded = true;
  if (err && err.exitCode === 4) err.closedByYou = true;
  return err;
};
// `args` as for `fleet restore`: [id] or ['--closed', id]. Always a connection waking its session
// (`--wake`): a session the owner closed stays closed.
async function restoreLinked(args, host) {
  if (!host || host === config.self) {
    try {
      return await cli.restore(args[0] === '--closed' ? ['--closed', '--wake', ...args.slice(1)] : args);
    } catch (err) {
      throw restoreFailure(err);
    }
  }
  const peerUrl = config.peers[host];
  if (!peerUrl) throw new Error(`${host} is not a peer with a web url`);
  const closed = args[0] === '--closed';
  const r = await proxyToPeer(peerUrl, {
    method: 'POST',
    pathname: `/api/hosts/${encodeURIComponent(host)}/dormant/restore`,
    body: JSON.stringify({ target: String(closed ? args[1] : args[0]), closed, ...(closed ? { wake: true } : {}) }),
    timeoutMs: 90000,
  });
  if (r.status !== 200) {
    const err = new Error(r.body?.error ?? `HTTP ${r.status} from ${host}`);
    err.status = r.status;
    if (r.body?.overloaded === true) err.overloaded = true;
    if (r.body?.closedByYou === true) err.closedByYou = true;
    throw restoreFailure(err);
  }
  return r.body;
}
// Slack links: the bridge runs on the `slack.host` server only (the others proxy /api/slack there).
let slack = null;
let slackShared = null;
let sharedRouter = null;
/**
 * A Slack bridge on this server: this host's own app (`slack`), or the shared app of
 * `slack.shared` (lib/slack-shared.mjs) — its own tokens, state file and Socket Mode connection.
 */
function makeSlackBridge({ settings, tokens, fileName, app = null, onEvent }) {
  const getBotToken = createKeySource({ name: tokens.bot, run });
  const call = createSlackApi({ getToken: getBotToken });
  const socket = createSocketClient({
    getAppToken: createKeySource({ name: tokens.app, run }),
    onEvent,
    log,
  });
  return createSlackBridge({
    settings,
    call,
    socket,
    app,
    self: config.self,
    // A link's session may run on any host: a peer is asked through its web server.
    listSessions: linkedSessions,
    send: sendToLinked,
    // slack.spawn: a mention opens a session on `host` — this server, else that peer's (a spawn
    // linked to Slack answers once the session is linked, ≤ ~1 min). One try: a host under heavy
    // load answers `overloaded`, and the bridge keeps the mention until it recovers.
    // Also a new session that takes over a link whose session cannot be restored.
    spawn: async (host, body) => {
      const local = !host || host === config.self;
      const loopback = loopbackFor(config.bind);
      const base = local ? `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}` : config.peers[host];
      if (!base) throw new Error(`${host} is not a peer with a web url`);
      const r = await proxyToPeer(base, {
        method: 'POST',
        pathname: `/api/hosts/${encodeURIComponent(local ? config.self : host)}/spawn`,
        body: JSON.stringify({ ...body, ctx: 'auto' }),
        timeoutMs: 120000,
      });
      if (r.status !== 200) throw spawnFailure(r, `HTTP ${r.status} from ${host}`);
      return r.body;
    },
    // A resident bot's link whose session cannot come back: that bot starts again on its host
    // (`POST …/jobs/:name/run { takeover }`), from its recipe, and the link moves to it.
    runBot: async (host, name, link) => {
      const local = !host || host === config.self;
      const loopback = loopbackFor(config.bind);
      const base = local ? `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}` : config.peers[host];
      if (!base) throw new Error(`${host} is not a peer with a web url`);
      const r = await proxyToPeer(base, {
        method: 'POST',
        pathname: `/api/hosts/${encodeURIComponent(local ? config.self : host)}/jobs/${encodeURIComponent(name)}/run`,
        body: JSON.stringify({ takeover: link }),
        timeoutMs: 120000,
      });
      if (r.status !== 200) throw spawnFailure(r, `HTTP ${r.status} from ${host || config.self}`);
      return r.body;
    },
    // A message for a link whose session is asleep wakes it (`fleet restore` on its host).
    restore: restoreLinked,
    // An idle linked session sleeps after its link's keep (default `connections.keep`, read live).
    sleepSession: sleepLinked,
    defaultKeep: () => config.connections?.keep ?? 0,
    file: path.join(fleetStateDir(process.env), fileName),
    download: createSlackDownload({ getToken: getBotToken }),
    // The owner's DM about a blocked session links to it in the web UI of the session's host.
    sessionUrl: (host, id) => {
      const base = host === config.self ? config.selfWeb : config.peers[host];
      return base ? `${base}/#/s/${encodeURIComponent(host)}/${encodeURIComponent(id)}` : null;
    },
    log,
  });
}
if (config.slack.enabled) {
  slack = makeSlackBridge({ settings: config.slack, tokens: TOKEN_NAMES, fileName: 'slack-links.json', onEvent: (event) => slack.handleEvent(event) });
}
// slack.shared: one Slack app for several hosts; this member routes what its connection gets.
if (config.slack.shared?.enabled) {
  const shared = config.slack.shared;
  slackShared = makeSlackBridge({
    settings: { owner: shared.owner, owners: shared.owners, spawn: { ...shared.spawn, host: config.self } },
    tokens: SHARED_TOKEN_NAMES,
    fileName: 'slack-shared-links.json',
    app: SHARED_APP,
    onEvent: (event) => sharedRouter.onEvent(event).catch((err) => logError(err, 'slack-shared event')),
  });
  const peerOf = (host) => {
    const base = config.peers[host];
    if (!base) throw new Error(`${host} is not a peer with a web url`);
    return base;
  };
  sharedRouter = createSharedRouter({
    self: config.self,
    members: shared.members,
    bridge: slackShared,
    prefer: shared.prefer,
    weights: shared.weights,
    log,
    peer: (host, { method, pathname, body }) => proxyToPeer(peerOf(host), { method, pathname, ...(body == null ? {} : { body: JSON.stringify(body) }), timeoutMs: 10000 }),
    // A member's load verdict and Claude usage: read here, or from its web server.
    readHost: async (host) => {
      if (host === config.self) {
        const usage = await cli.usage().catch(() => null);
        return { load: loadMonitor.enabled() ? loadMonitor.current() : null, usage };
      }
      const base = peerOf(host);
      const [l, u] = await Promise.all([
        proxyToPeer(base, { method: 'GET', pathname: '/api/load', timeoutMs: 5000 }),
        proxyToPeer(base, { method: 'GET', pathname: `/api/hosts/${encodeURIComponent(host)}/usage`, timeoutMs: 8000 }).catch(() => null),
      ]);
      if (l.status !== 200) throw new Error(l.body?.error ?? `HTTP ${l.status}`);
      return { load: l.body?.load ?? null, usage: u?.status === 200 ? u.body : null };
    },
  });
}
// Veranda links (opt-in, config `veranda`): the bridge runs on the `veranda.host` server only.
const veranda = config.veranda.enabled
  ? createVerandaBridge({
      settings: config.veranda,
      self: config.self,
      client: createVerandaClient({ socket: config.veranda.socket }),
      listSessions: linkedSessions,
      send: sendToLinked,
      // Guests' files land on the session's host, in its uploads dir (like a file dropped in the UI).
      saveFile: saveFileOnLinked,
      // Like Slack: a guest message for a sleeping session wakes it; an idle one sleeps after keep.
      restore: restoreLinked,
      sleepSession: sleepLinked,
      defaultKeep: () => config.connections?.keep ?? 0,
      file: path.join(fleetStateDir(process.env), 'veranda-links.json'),
      auditFile: path.join(fleetStateDir(process.env), 'veranda-audit.log'),
      log,
    })
  : null;
// GitHub links: the bridge runs on the `github.host` server only, as this host's `gh` account.
// It starts and resumes sessions on this host, through its own POST spawn and the fleet CLI.
const github = config.github.enabled
  ? createGithubBridge({
      settings: config.github,
      self: config.self,
      // `github.gh`: a wrapper that runs gh as an app (its own token), instead of this host's gh.
      gh: (args, opts) => run(config.github.gh ?? ghBin, args, opts),
      // A link's session may run on any host, like Slack's.
      listSessions: linkedSessions,
      send: sendToLinked,
      // A host under heavy load: the error keeps `overloaded`, the bridge tries again next poll.
      spawn: async (body) => {
        const loopback = loopbackFor(config.bind);
        const base = `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}`;
        const r = await proxyToPeer(base, {
          method: 'POST',
          pathname: `/api/hosts/${encodeURIComponent(config.self)}/spawn`,
          body: JSON.stringify({ ...body, ctx: 'auto' }),
          timeoutMs: 120000,
        });
        if (r.status !== 200) throw spawnFailure(r, `HTTP ${r.status} from spawn`);
        return r.body;
      },
      sleep: sleepLinked,
      close: closeLinked,
      restore: restoreLinked,
      defaultKeep: () => config.connections?.keep ?? 0,
      file: path.join(fleetStateDir(process.env), 'github-links.json'),
      log,
    })
  : null;
// Productive links: the bridge runs on the `productive.host` server only, as the Productive
// account whose API token this host holds. Starts and resumes sessions like the GitHub bridge.
const productive = config.productive.enabled
  ? createProductiveBridge({
      settings: config.productive,
      self: config.self,
      api: createProductiveApi({
        org: config.productive.org,
        token: createSecret({ file: config.productive.tokenFile, service: config.productive.keychain, run, minLength: 16, log }),
      }),
      listSessions: linkedSessions,
      send: sendToLinked,
      spawn: async (body) => {
        const loopback = loopbackFor(config.bind);
        const base = `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}`;
        const r = await proxyToPeer(base, {
          method: 'POST',
          pathname: `/api/hosts/${encodeURIComponent(config.self)}/spawn`,
          body: JSON.stringify({ ...body, ctx: 'auto' }),
          timeoutMs: 120000,
        });
        if (r.status !== 200) throw spawnFailure(r, `HTTP ${r.status} from spawn`);
        return r.body;
      },
      sleep: sleepLinked,
      restore: restoreLinked,
      defaultKeep: () => config.connections?.keep ?? 0,
      file: path.join(fleetStateDir(process.env), 'productive-links.json'),
      log,
    })
  : null;
// Productive chat connections: the bridge runs on the `productiveChat.host` server only, as the
// Productive agent whose runtime token this host holds; it connects out to Productive (a socket,
// else a long-poll), never in.
const productiveChatToken = createRuntimeTokenStore({
  file: config.productiveChat.tokenFile,
  loginFile: path.join(fleetStateDir(process.env), 'productive-chat-token'),
  secret: createSecret({ file: config.productiveChat.tokenFile, service: config.productiveChat.keychain, run, minLength: 16, log }),
  loginSecret: createSecret({ file: path.join(fleetStateDir(process.env), 'productive-chat-token'), minLength: 16, log }),
});
const productiveChat = config.productiveChat.enabled
  ? createProductiveChatBridge({
      settings: config.productiveChat,
      self: config.self,
      version: VERSION,
      runtime: createRuntimeApi({ base: config.productiveChat.url, token: productiveChatToken.get }),
      saveToken: productiveChatToken.save,
      listSessions: linkedSessions,
      send: sendToLinked,
      spawn: async (body) => {
        const loopback = loopbackFor(config.bind);
        const base = `http://${loopback.includes(':') ? `[${loopback}]` : loopback}:${config.port}`;
        const r = await proxyToPeer(base, {
          method: 'POST',
          pathname: `/api/hosts/${encodeURIComponent(config.self)}/spawn`,
          body: JSON.stringify({ ...body, ctx: 'auto' }),
          timeoutMs: 120000,
        });
        if (r.status !== 200) throw spawnFailure(r, `HTTP ${r.status} from spawn`);
        return r.body;
      },
      sleep: sleepLinked,
      restore: restoreLinked,
      defaultKeep: () => config.connections?.keep ?? 0,
      file: path.join(fleetStateDir(process.env), 'productive-chat-links.json'),
      log,
    })
  : null;
// Prompt queue: messages typed while a session works go in one per run, once it is idle again.
const queue = createPromptQueue({
  file: path.join(fleetStateDir(process.env), 'prompt-queue.json'),
  listSessions: async () => {
    const host = await fleet.localHost({ force: true });
    return host.ok ? host.sessions : null;
  },
  send: (session, text) => backend.send(session, text),
  log,
});
// Session recovery: dormant sessions after a reboot (`fleet --local restore … --json`).
const dormant = createDormant({ cli, log });
// Voice: an OpenAI key for speech-to-text (voice prompts) and one for text-to-speech (the
// operator's replies) — OPENAI_TEXT_TO_SPEECH_API_KEY, else the transcription key.
const transcribeKey = createKeySource({ run });
const ttsKey = createKeySource({ name: SPEECH_KEY_NAME, run });
const speechKey = async () => (await ttsKey()) ?? (await transcribeKey());
const elevenKey = createKeySource({ name: ELEVENLABS_KEY_NAME, run });
const transcriber = createTranscriber({ getKey: transcribeKey, getElevenKey: elevenKey, keepDir: expandHome(DEFAULT_VOICE_FAILED_DIR), ...config.voice, log });
// Voice memos: segments transcribed with the same key, titled by `claude -p`.
const memos = !featureOn(config.features, 'memos') ? null : createMemos({ ...config.memos, transcriber, ask: createClaudeAsk({ bin: claudeBin, run }), log });
// Meetings: a memo recording a session listens to; the API hands itself over as the way to the session's queue.
const meetings = memos ? createMeetings({ store: memos.store, log }) : null;
memos?.setMeetings(meetings);
// Live voice (opt-in, web.features.live): a meeting without the memo, on the meetings above.
const live = createLive({ enabled: featureOn(config.features, 'live'), meetings, log });
// ghIdentities and usage as the config file has them now: a spawn sees a `fleet config set` (a new
// identity, usage.enabled) at once, like the CLI, with no restart.
const reloadSpawnSettings = createSpawnSettingsReloader({ config, log });
const spawner = createSpawner({
  run,
  tmux: config.tmux,
  launcher: config.claude,
  launchers: config.launchers,
  ghIdentities: () => (reloadSpawnSettings(), config.ghIdentities),
  ghIdentityLauncher: (name, launcher) => cli.ghIdentityLauncher(name, launcher),
  harnessDefaults: () => config.harnessDefaults,
  refuse: config.spawn === false ? noSpawnMessage(config.self) : null,
  busy: () => {
    const held = loadMonitor.busy();
    if (!held) loadMonitor.noteSpawn();
    return held;
  },
  // Subscription fallback (lib/usage.mjs): the CLI decides; off unless config `usage.enabled`.
  place: (q) => (reloadSpawnSettings(), config.usage?.enabled ? cli.usageCheck(q) : Promise.resolve(null)),
});
// Switched off (web.features.operator: false): no operator at all.
const operator = featureOn(config.features, 'operator') ? createOperator({ config, fleet, spawner, backend, log }) : null;
const killer = createKiller({ run, tmux: config.tmux, closeIterm: (s) => backend.closeIterm(s) });
const relief = createRelief({
  settings: () => loadMonitor.settings(),
  listSessions: () => fleet.localSessions({ force: true }),
  readUse: (sessions) => readProcessUse({ run, sessions, processes: loadMonitor.settings().processes }),
  // An outside process (`resources.processes`) that has outgrown itself: its command (a login
  // shell's PATH, where tools like a VM's CLI live), else SIGTERM — a daemon its clients start again.
  restartProcess: async ({ entry, pids }) => {
    if (entry.command) {
      await run(process.env.SHELL || '/bin/sh', ['-lc', entry.command], { timeout: 5 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 });
      return;
    }
    for (const pid of pids) {
      if (pid <= 1 || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // gone already
      }
    }
  },
  // Orphaned automation browsers (lib/load.mjs#orphanBrowsers): SIGTERM, then SIGKILL whatever of
  // them (helpers included) is still there 5 s later.
  readBrowsers: (minAgeS) => readOrphanBrowsers({ run, minAgeS }),
  killBrowsers: async (list) => {
    const sig = (pid, s) => {
      if (pid <= 1 || pid === process.pid) return;
      try {
        process.kill(pid, s);
      } catch {
        // gone already
      }
    };
    for (const b of list) sig(b.pid, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 5000));
    for (const b of list) for (const pid of b.pids) sig(pid, 'SIGKILL');
  },
  // A session that was working when relief stopped it: once it is back and idle, it is told so
  // (through the prompt queue, so it never types into a session that is not ready).
  onRestored: (entry) => queue.add({ session_id: entry.id }, { text: RELIEF_RESUME_PROMPT }),
  // As Deactivate does (api `sleep`): `fleet sleep`, and an iTerm session's tab closes. Then what
  // the session left running (a dev server, a watcher, its process group) goes too: the memory
  // relief came for is theirs as much as the agent's.
  sleepSession: async (s, pids = []) => {
    await cli.sleep({ target: s.session_id, reason: 'relief', note: 'back when the host recovers' });
    if (s.backend === 'iterm') await killer.closeTab?.(s).catch(() => {});
    for (const pid of pids) {
      if (pid === s.pid || pid <= 1 || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // gone with its agent
      }
    }
    fleet.invalidate?.();
  },
  residents: async () => new Set((await cli.jobs()).filter((j) => j?.on?.slack || j?.on?.always).map((j) => j.name)),
  isOperator: (s) => (operator?.isOperator(s) ?? false) || (inbox?.isSteward(s) ?? false),
  // Once the host recovers, what it deactivated comes back, one at a time.
  file: path.join(fleetStateDir(process.env), 'relief.json'),
  restoreSession: async (id) => {
    try {
      const r = await cli.restore([id]);
      fleet.invalidate?.();
      return r;
    } catch (err) {
      throw restoreFailure(err);
    }
  },
  connected: () => connectedHere(),
  log,
});
/**
 * This host's session ids with an active Slack, GitHub or Productive link, from the bridge that
 * links this host's sessions for each (`<kind>.bridges[self]`, else `<kind>.host`): this server's
 * own, or that peer's (`?local=1`, never chained). Null when one cannot be asked: relief decides
 * nothing then.
 */
async function connectedHere() {
  const kinds = [
    [config.slack, '/api/slack', () => slack?.list()],
    [config.github, '/api/github', () => github?.status()],
    [config.productive, '/api/productive', () => productive?.status()],
    [config.productiveChat, '/api/productive-chat', () => productiveChat?.status()],
  ];
  const ids = new Set();
  for (const [cfg, pathname, here] of kinds) {
    const b = cfg?.bridges?.[config.self] ?? cfg?.host ?? null;
    if (!b) continue;
    let links;
    if (b === config.self) {
      links = (await here())?.links ?? []; // off on this server: none
    } else {
      if (!config.peers[b]) continue; // a bridge with no web url cannot link sessions here either
      const r = await proxyToPeer(config.peers[b], { pathname, timeoutMs: 8000 });
      if (r.status !== 200) return null;
      links = r.body?.links ?? [];
    }
    for (const l of links) if ((l.host || b) === config.self && typeof l.session === 'string') ids.add(l.session);
  }
  // The shared Slack app's connections of this member's sessions live on its own bridge here.
  for (const l of (await slackShared?.list())?.links ?? []) if ((l.host || config.self) === config.self && typeof l.session === 'string') ids.add(l.session);
  return ids;
}
// One transcript reader: the chat and the review threads (their replies) share its cache.
const transcripts = createTranscriptReader();
// The inbox (after the queue, the spawner and the transcripts its steward needs): the ledger in
// `<fleet state>/inbox.db`, and the steward — an always-on bot (`bots.inbox-steward`) in its own
// workspace that keeps the ledger from digests typed through its prompt queue.
const inbox = config.inbox.enabled && hasInboxToken(inboxTokenSources)
  ? createInbox({
      settings: config.inbox,
      cli,
      getFleet: async () => fleetAccess.peekFleet() ?? (await fleetAccess.buildFleet()),
      slackApi: inboxSlackApi,
      file: path.join(fleetStateDir(process.env), 'inbox.json'),
      ledgerFile: path.join(fleetStateDir(process.env), 'inbox.db'),
      makeSteward: ({ state, save }) =>
        createSteward({
          dir: path.join(fleetStateDir(process.env), 'inbox-steward'),
          config,
          settings: config.inbox,
          state,
          save,
          fleet,
          // An always-on bot (plain: internal/core/bots, `on.always`) that the bots tick keeps live.
          bots: {
            list: () => cli.jobs(),
            set: (recipe) => cli.configSet({ key: `bots.${STEWARD_NAME}`, value: recipe, configFile: config.configFile ?? null }),
            run: () => cli.jobRunNow(STEWARD_NAME, { ignoreLoad: true }),
          },
          queue,
          backend,
          transcripts,
          killTmux: (name) => run(config.tmux ?? 'tmux', ['kill-session', '-t', `=${name}`], { timeout: 5000 }),
          log,
        }),
      log,
    })
  : null;
// Files each session worked on: file links resolve against them, the diff reviewer finds the checkouts it edits.
const touched = createTouchedIndex();

const differ = createDiffer({ run });
const architectures = createArchitectures({ config, configFile: config.configFile ?? configPath(process.env), cli, log: (m) => console.log(m) });
// Switched off (web.features.architectures): no agents to talk with about a map (nor their reaper).
const archTalks = !archOn ? null : createArchTalks({
  load: async ({ archId, kind, prs }) => architectures.canvas(archId, { kind, prs }),
  bins: {
    claude: claudeBin,
    codex: resolveBinary('codex', { extraDirs: [path.join(os.homedir(), '.local', 'bin')] }),
    pi: resolveBinary('pi', { extraDirs: [path.join(os.homedir(), 'bin'), path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.pi', 'agent', 'bin')] }),
  },
  log,
});
// What this machine lacks (no config, an unbuilt UI, an unreadable web.auth token): the "Fleet isn't
// set up yet" page and the prompt in /api/settings (lib/setup.mjs).
const setup = createSetup({
  configFile: config.configFile,
  configPath: configPath(process.env),
  webDir: ROOT,
  uiDir: config.uiDir,
  self: config.self,
  authKeychain: config.authKeychain,
  authTokenFile: config.authTokenFile,
});
const handleApi = createApi({
  config,
  setup,
  fleet,
  backend,
  transcripts,
  spawner,
  loadMonitor,
  loadProcesses: async () => {
    const host = await fleet.localHost({ force: true });
    return readProcessUse({ run, sessions: host.ok ? host.sessions : [] });
  },
  // Only under a supervisor that starts it again (launchd KeepAlive: XPC_SERVICE_NAME; systemd:
  // INVOCATION_ID); otherwise a restart from the UI would just stop it.
  restartSelf:
    process.env.XPC_SERVICE_NAME === 'fleet.web' || process.env.INVOCATION_ID
      ? () => {
          log('[fleet-web] restart asked from Settings → Host load');
          setTimeout(() => shutdown('restart'), 300).unref?.();
        }
      : null,
  killer,
  cli,
  autoNamer,
  spawnNamer,
  uploader,
  // Focus mode: the commands in web.focus (start / stop / status), run here when this is the focus host.
  focus: createFocus({ run, start: config.focus.start, stop: config.focus.stop, status: config.focus.status, minutes: config.focus.minutes }),
  transcriber,
  memos,
  meetings,
  live,
  speaker: createSpeaker({ getKey: speechKey, voice: config.operator.voice ?? undefined, log }),
  operator,
  files: createFiles({ home: os.homedir(), run, touched, roots: config.files.roots }),
  touched,
  // `brain:` completes from the same folder as the Brain explorer.
  completer: createCompleter({ home: os.homedir(), run, brainRoot: config.brain?.root ?? null, brainExclude: config.brain?.exclude ?? [] }),
  differ,
  // The diff reviewer's entries: each checkout's repo + PR, the brief's PRs without a worktree.
  // GitHub switched off: the reviewer diffs checkouts only (no PR looked up with gh).
  reviewPrs: githubOn ? createReviewPrs({ gh: (args, opts) => run(ghBin, args, opts), differ, clones: () => cli.repos({ all: false }) }) : null,
  // Diff reviewer side questions: a read-only `claude -p` fork of the session, kept in memory only.
  asks: createAsks({ bin: claudeBin }),
  // PR review notes (the reviewer on a PR without a session); posting one runs this host's gh.
  prNotes: createPrNotes({ dir: path.join(fleetStateDir(process.env), 'pr-notes'), gh: (args, opts) => run(ghBin, args, opts) }),
  // Diff reviewer threads: typed into the session like a send, answers read from its transcript.
  reviews: createReviews({
    dir: path.join(fleetStateDir(process.env), 'reviews'),
    send: (session, text) => backend.send(session, text),
    messages: async (session) => (await transcripts.messages(session, 500))?.messages ?? null,
  }),
  // The spec map's agent layer (groups, extra nodes / edges, notes), per reviewed session.
  specMapAnnotations: createSpecMapAnnotations({ dir: path.join(fleetStateDir(process.env), 'spec-maps') }),
  // The Brain explorer (web.brain, or web.notes / ~/.brainrc): served at /api/hosts/:host/notes.
  notes: createNotes({ config: config.brain, home: os.homedir(), run }),
  // Beads (bd) issues a session works on: on when this host has `bd`.
  beads: (() => {
    const bdBin = resolveBinary('bd');
    return featureOn(config.features, 'beads') && path.isAbsolute(bdBin) ? createBeads({ bd: (args, opts) => run(bdBin, args, opts), extractor: briefExtractor, settings: config.beads }) : null;
  })(),
  // Settings → Start directories: writes through `fleet config set`, hot-reloads config.spawnDirs.
  spawnDirs: createSpawnDirsEditor({ config, configFile: config.configFile ?? configPath(process.env), cli }),
  // Architecture maps: Settings → Architectures, builds run here, the viewer page.
  architectures,
  // Talk to an agent about a map: a headless Claude / Codex / pi conversation, run here (lib/arch-talk.mjs).
  archTalks,
  // Settings → Git repos: `fleet --local repos …` + `fleet config set repos`.
  repos: createRepos({ cli, configFile: config.configFile ?? configPath(process.env), self: config.self }),
  // Jobs screen: `fleet --local jobs …` (list / show / run now / enable|disable).
  jobs: createJobs({ cli, self: config.self }),
  briefs,
  stacks,
  dormant,
  grouper,
  inbox,
  inboxTokens: inboxTokenSources,
  reloadSpawnSettings,
  // Settings → VS Code in Fleet: it lacks its CLI on this host.
  codeCli: () => findCodeCli({ explicit: config.code.cli }),
  // Settings → GitHub: it lacks gh on this host.
  ghCli: () => path.isAbsolute(ghBin),
  slack,
  slackShared,
  sharedRouter,
  veranda,
  github,
  productive,
  productiveChat,
  queue,
  name: NAME,
  version: VERSION,
  build: BUILD,
  logError,
});

fleetAccess = handleApi;

// A browser can reach this server by these names (lib/guard.mjs); anything else is refused.
const guard = createRequestGuard({
  names: [
    ...config.hosts,
    ...Object.values(config.hostAddrs),
    ...[config.selfWeb, ...Object.values(config.peers)].filter(Boolean).map((u) => new URL(u).hostname.replace(/^\[|\]$/g, '')),
    ...machineNames(),
  ],
  allowedHosts: config.allowedHosts,
});

// web.bind: one address, or a specific one (a tailnet IP) plus loopback (lib/guard.mjs).
const addresses = listenAddresses(config.bind);
// web.auth: a token on every request, loopback included (lib/auth.mjs); off unless configured. The
// token and the phone password live in the Keychain, or in owner-only files (tokenFile / passwordFile).
const auth = createAuth({
  enabled: Boolean(config.authKeychain || config.authTokenFile),
  getToken: createSecret({ file: config.authTokenFile, service: config.authKeychain, run, minLength: MIN_TOKEN_LENGTH, log }),
  getPassword: createSecret({ file: config.authPasswordFile, service: config.authPasswordKeychain, run, minLength: MIN_PASSWORD_LENGTH, log }),
  log,
});
// Peers whose web.auth wants a token (hosts.<name>.webTokenFile, else webTokenKeychain): read now
// and, while one is missing (a locked Keychain, no file yet), again every 30 s.
const peerTokenOrigins = [...new Set([...Object.keys(config.peerTokenKeychains), ...Object.keys(config.peerTokenFiles ?? {})])];
const peerTokenSources = peerTokenOrigins.map((origin) => [
  origin,
  createSecret({ file: config.peerTokenFiles?.[origin] ?? null, service: config.peerTokenKeychains[origin] ?? null, run, minLength: MIN_TOKEN_LENGTH, log }),
]);
async function loadPeerTokens() {
  const entries = await Promise.all(peerTokenSources.map(async ([origin, get]) => [origin, await get()]));
  setPeerTokens(Object.fromEntries(entries.filter(([, t]) => t)));
  if (entries.some(([, t]) => !t)) setTimeout(loadPeerTokens, 30 * 1000).unref();
}
if (peerTokenSources.length) loadPeerTokens().catch((err) => logError(err, 'peer tokens'));
// VS Code's web UI at /code/<host>/ (lib/code.mjs): this host's serve-web, or a peer's through it.
const code = createCodeProxy({ config, log, logError });
const servers = addresses.map(() => createHttpServer({ handleApi, uiDir: config.uiDir, guard, auth, code, theme: config.theme, setup, log, logError }));
for (const s of servers) {
  s.on('error', (err) => {
    // A tailnet address that is not up yet (EADDRNOTAVAIL): exit, launchd starts us again.
    logError(err, 'server');
    process.exit(1);
  });
}
for (const [i, s] of servers.entries()) if (i > 0) s.listen(config.port, addresses[i]);

// web.relay: the filtered CONNECT proxy (lib/relay.mjs). A listen address that is not up yet (a
// tailnet IP at boot) or taken is retried every 30 s; it never takes the web server down.
let relay = null;
if (config.relay) {
  const { host, port, via, allow } = config.relay;
  relay = createRelay({ allow, via, log });
  const where = `${host.includes(':') ? `[${host}]` : host}:${port}`;
  relay.on('error', (err) => {
    log(`[relay] cannot listen on ${where}: ${err.code ?? err.message}; retrying in 30 s`);
    setTimeout(() => relay.listen(port, host), 30 * 1000).unref();
  });
  relay.listen(port, host, () => log(`[relay] listening on ${where} → ${allow.join(', ')}${via ? ` via ${via.url}` : ' (direct)'}`));
}

servers[0].listen(config.port, addresses[0], () => {
  log(`[fleet-web] self=${config.self} listening on ${addresses.map((a) => `http://${a.includes(':') ? `[${a}]` : a}:${config.port}`).join(', ')}`);
  if (config.allowedHosts.length) log(`[fleet-web] allowedHosts=${config.allowedHosts.join(',')}`);
  log(`[fleet-web] auth ${auth.enabled ? `on (${config.authTokenFile ? `token file ${config.authTokenFile}` : `Keychain ${config.authKeychain}`}${config.authPasswordFile ? `, password file ${config.authPasswordFile}` : config.authPasswordKeychain ? `, password ${config.authPasswordKeychain}` : ''})` : 'off'}`);
  log(`[fleet-web] config=${config.configFile ?? '(none, defaults)'} peers=${Object.keys(config.peers).join(',') || '(none)'}`);
  log(`[fleet-web] fleet=${config.fleetBin} tmux=${config.tmux} ui=${config.uiDir ?? '(none)'}`);
  if (config.autoName.enabled) {
    autoNamer.start();
    log(`[fleet-web] autoname every ${config.autoName.intervalMinutes}m (fleet name --all --settled --adopt-tmux)`);
  } else {
    log('[fleet-web] autoname off (web.autoName.enabled = false)');
  }
  uploader.start();
  // A running operator keeps its workspace current (its ./api helper names this server's port).
  if (operator) {
    operator.prepare().catch((err) => logError(err, 'operator workspace'));
    operator.start();
  }
  if (operator && config.operator.clearIdleMinutes) log(`[fleet-web] operator: /clear after ${config.operator.clearIdleMinutes}m idle`);
  if (memos) log(`[fleet-web] memos ${config.memos.dir} (audio ${config.memos.audioDir})`);
  log(`[fleet-web] uploads ${config.uploads.dir} (max ${config.uploads.maxMB} MB, kept ${config.uploads.retentionDays || '∞'} days)`);
  if (grouper) {
    grouper.start();
    log(`[fleet-web] grouping every ${config.grouping.intervalMinutes}m (fleet group, all hosts)`);
  } else if (config.grouping.host && config.grouping.host !== config.self) {
    log(`[fleet-web] grouping: served by ${config.grouping.host}`);
  } else {
    log('[fleet-web] grouping off (web.grouping.enabled = false)');
  }
  if (config.briefs.enabled) {
    briefs.start();
    const b = config.briefs;
    log(`[fleet-web] briefs on (${b.dir}; ${b.model}, idle ${b.idleMs / 1000}s, every ≥ ${b.minIntervalMs / 60000}m per session, ≤ ${b.maxCallsPerHour}/h)`);
  } else {
    log(`[fleet-web] briefs: background generation off (web.briefs.enabled = false); ${config.briefs.dir}`);
  }
  if (inbox) {
    inbox.start();
    const ib = config.inbox;
    log(`[fleet-web] inbox on (${inboxSlackApi ? `Slack poller every ${ib.slackMinutes}m; ` : 'no Slack token; '}steward ${ib.stewardModel}, digests ≥ ${ib.digestMinutes}m apart in working time, ≥ ${ib.digestMinutesOff}m outside${ib.comms ? `; mail every ${ib.scanMinutes}m` : ''})`);
  } else if (config.inbox.host && config.inbox.host !== config.self) {
    log(`[fleet-web] inbox: served by ${config.inbox.host}`);
  }
  // §stew.bot: no inbox here → no steward bot either (one left from when this host ran it).
  if (!inbox) {
    const stewardDir = path.join(fleetStateDir(process.env), 'inbox-steward');
    cli
      .jobs()
      .then(async (list) => {
        const bot = list.find((j) => j?.name === STEWARD_NAME && j.dir === stewardDir);
        if (!bot) return;
        await cli.configSet({ key: `bots.${STEWARD_NAME}`, value: null, configFile: config.configFile ?? null });
        for (const s of bot.live ?? []) if (s.tmuxSession) await run(config.tmux ?? 'tmux', ['kill-session', '-t', `=${s.tmuxSession}`], { timeout: 5000 }).catch(() => {});
        log(`[fleet-web] inbox: removed the steward bot (the inbox runs on ${config.inbox.host ?? 'no host'})`);
      })
      .catch(() => {});
  }
  queue.start();
  if (slack || github || productive || productiveChat || veranda) {
    // slack.owner / slack.spawn / github.spawn: live from the config file (`fleet config set`), no restart.
    const reloadSlack = createSlackSettingsReloader({ config, log });
    setInterval(() => {
      if (reloadSlack()) log(`[fleet-web] settings reloaded: slack.owner=${config.slack.owner ?? '(none)'}`);
    }, 5000).unref();
  }
  if (github) {
    github.start();
    const from = config.github.spawn?.from ?? [];
    log(`[fleet-web] github connections on (notifications of this host's gh; review requests start sessions: ${config.github.spawn ? (from.length ? from.join(', ') : 'nobody') : 'off'})`);
  } else if (!githubOn) {
    log('[fleet-web] github off (web.features.github = false): no connections, PR list, PR states or PR reviews here');
  } else if (config.github.host) {
    log(`[fleet-web] github connections: served by ${config.github.host}`);
  }
  if (productive) {
    productive.start();
    const from = config.productive.spawn?.from ?? [];
    log(`[fleet-web] productive connections on (inbox of this host's Productive account; mentions start sessions: ${config.productive.spawn ? (from.length ? `${from.length} people` : 'nobody') : 'off'})`);
  } else if (config.productive.host) {
    log(`[fleet-web] productive connections: served by ${config.productive.host}`);
  }
  if (productiveChat) {
    productiveChat.start();
    const sp = config.productiveChat.spawn;
    log(`[fleet-web] productive chat connections on (${config.productiveChat.realtime ? `the socket of ${config.productiveChat.realtime}, falling back to long-polls` : `long-polling ${config.productiveChat.url}`} as the agent of this host's runtime token; wakes start sessions: ${sp ? (sp.from.length ? sp.from.join(', ') : 'whoever Productive lets wake the agent') : 'off'})`);
  } else if (config.productiveChat.host) {
    log(`[fleet-web] productive chat connections: served by ${config.productiveChat.host}`);
  }
  loadMonitor.start();
  if (config.usage.enabled) log(`[fleet-web] subscription fallback on (${Object.entries(config.usage.fallback).filter(([, t]) => t).map(([f, t]) => `${f}→${t}`).join(', ')}; session ${config.usage.limits.session}%, weekly ${config.usage.limits.weekly}%)`);
  if (config.resources.enabled) log(`[fleet-web] host load monitor on (load ${config.resources.load.hot}/${config.resources.load.critical}× cores; new sessions wait while hot)`);
  if (slackShared) {
    slackShared.start();
    log(`[fleet-web] shared Slack app on (members ${config.slack.shared.members.join(', ')}; ${SHARED_TOKEN_NAMES.bot} + ${SHARED_TOKEN_NAMES.app} from env or Keychain)`);
  }
  if (slack) {
    slack.start();
    // The owner hears when a host goes under heavy load, gets worse, or recovers.
    if (config.slack.owner) {
      const alerts = createLoadAlerts({
        hosts: () => config.hosts,
        fetchLoad: async (host) => {
          // A host with `resources.alerts: false` (a second fleet on the same machine) is not told about.
          if (host === config.self) return loadMonitor.enabled() && loadMonitor.settings().alerts !== false ? loadMonitor.current() : null;
          if (!config.peers[host]) return null;
          const r = await proxyToPeer(config.peers[host], { method: 'GET', pathname: '/api/load', search: '', timeoutMs: 5000 });
          return r.status === 200 && r.body?.enabled !== false && r.body?.alerts !== false ? r.body?.load ?? null : null;
        },
        notify: (text) => slack.notifyOwner(text),
        file: path.join(fleetStateDir(process.env), 'load-alerts.json'),
        log,
      });
      setInterval(() => alerts.tick().catch((err) => log(`[load] alerts: ${err?.message ?? err}`)), 30 * 1000).unref();
      // …and when a host's subscription reaches its limit or recovers (lib/usage.mjs).
      const usageAlerts = createUsageAlerts({
        hosts: () => config.hosts,
        check: async (host, harness) => {
          if (host === config.self) return (reloadSpawnSettings(), config.usage?.enabled) ? cli.usageCheck({ harness }) : null;
          if (!config.peers[host]) return null;
          const r = await proxyToPeer(config.peers[host], {
            method: 'GET',
            pathname: `/api/hosts/${encodeURIComponent(host)}/usage/check`,
            search: `?harness=${harness}`,
            timeoutMs: 25000,
          });
          return r.status === 200 ? r.body : null;
        },
        notify: (text) => slack.notifyOwner(text),
        file: path.join(fleetStateDir(process.env), 'usage-alerts.json'),
        log,
      });
      setInterval(() => usageAlerts.tick().catch((err) => log(`[usage] alerts: ${err?.message ?? err}`)), 5 * 60 * 1000).unref();
    }
    log(`[fleet-web] slack connections on (Socket Mode; ${TOKEN_NAMES.bot} + ${TOKEN_NAMES.app} from env or Keychain)`);
  } else if (!featureOn(config.features, 'slack')) {
    log('[fleet-web] slack off (web.features.slack = false): no connections, no owner DMs');
  } else if (config.slack.host) {
    log(`[fleet-web] slack connections: served by ${config.slack.host}`);
  }
  if (veranda) {
    // Polls only while a link is active.
    veranda.start().catch((err) => log(`[fleet-web] veranda: ${err?.message ?? err}`));
    log(`[fleet-web] veranda connections on (bot API at ${config.veranda.socket})`);
  } else if (config.veranda.host) {
    log(`[fleet-web] veranda connections: served by ${config.veranda.host}`);
  }
  // The sync judges members on other hosts with the merged fleet (the warm snapshot when someone
  // is watching, else one fresh build); a sibling started on a peer is found in that peer's list.
  stacks.attach({
    fleetBody: async () => handleApi.peekFleet() ?? (await handleApi.buildFleet()),
    peerSessions: async (name) => {
      const url = config.peers[name];
      if (!url) return null;
      const h = await fetchPeerHost(name, url, { timeoutMs: 6000 });
      return h.ok ? h.sessions : null;
    },
  });
  stacks.start();
  log(config.stacks.sync
    ? `[fleet-web] stacks: sync every ${config.stacks.syncMinutes}m while a session is in a stack (fleet stack sync)`
    : `[fleet-web] stacks: background sync off (${featureOn(config.features, 'stacks') ? 'FLEET_WEB_STACKS=0' : 'web.features.stacks = false'})`);
  if (config.restore.onBoot && config.spawn === false) {
    log('[fleet-web] restore.onBoot: skipped, this host runs no agent sessions (spawn: false)');
  } else if (config.restore.onBoot) {
    log('[fleet-web] restore.onBoot: bringing back dormant sessions (fleet restore --all)');
    dormant.restoreOnBoot({ markerFile: config.restore.markerFile }).then((r) => {
      if (r?.restored?.length) handleApi.refreshFleet();
    });
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`[fleet-web] ${signal} received, shutting down`);
  autoNamer.stop();
  spawnNamer?.stop();
  grouper?.stop();
  briefs.stop();
  inbox?.stop();
  queue.stop();
  slack?.stop();
  slackShared?.stop();
  veranda?.stop();
  github?.stop();
  productive?.stop();
  productiveChat?.stop();
  stacks.stop();
  operator?.stop();
  archTalks?.closeAll();
  live.closeAll();
  uploader.stop();
  handleApi.stop();
  relay?.close();
  code.stop();
  const timer = setTimeout(() => process.exit(0), 3000);
  timer.unref?.();
  let open = servers.length;
  for (const s of servers) {
    s.close(() => {
      if (--open > 0) return;
      log('[fleet-web] closed');
      process.exit(0);
    });
    s.closeIdleConnections?.();
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => logError(err, 'uncaughtException'));
process.on('unhandledRejection', (err) => logError(err, 'unhandledRejection'));
