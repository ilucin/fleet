// Types for the fleet web HTTP API (specified in plain/internal/: core/web-api.plain and each area's module).
// The API is a stable contract: fields are only ever added, so unknown extra
// fields are fine and everything a UI does not strictly need is optional.

export type SessionStatus = 'busy' | 'idle' | 'waiting' | 'unknown'
export type Backend = 'iterm' | 'tmux' | 'unknown'

/** One Claude Code session: a `fleet list --json` row plus the host it runs on. */
/** A subagent of a session (`background.agents[]`). */
export interface BackgroundAgent {
  id: string
  description: string | null
  /** The subagent type: `general-purpose`, `Explore`, … */
  type: string | null
  model: string | null
  /** false: a foreground agent — the main thread waits on it. */
  background: boolean
  started_at: number | null
  /** Its transcript's last write. */
  last_activity_at: number | null
  /** Its last tool call: `Bash: run the tests`. */
  activity: string | null
  /** Background shells of its own that still run (on `waiting` agents). */
  shells?: number
}

export interface SessionBackground {
  agents: BackgroundAgent[]
  shells: number
  /** Agents whose turn ended while their own shells run; Claude resumes them when one reports. */
  waiting?: BackgroundAgent[]
}

export interface Session {
  host: string
  session_id: string
  pid?: number
  name?: string | null
  cwd?: string | null
  /** Unknown strings are possible from newer CLIs — treat as `unknown`. */
  status?: SessionStatus | string | null
  /** Last activity, epoch ms. */
  updated_at?: number | null
  /** Last human prompt, epoch ms; null when unknown (no prompt yet, Codex / pi, older CLI). */
  prompted_at?: number | null
  tty?: string | null
  backend?: Backend | string | null
  /** iTerm session id or tmux pane id (`%87`). */
  handle?: string | null
  tab?: string | null
  tmux_session?: string | null
  name_source?: string | null
  waiting_for?: string | null
  /** First prompt, trimmed to ~300 chars for transport. */
  title?: string | null
  gen_title?: string | null
  /**
   * The session's one title, computed by the CLI (core::title::display_title): the chosen
   * Claude name, else the generated title, else a heuristic. Older CLIs omit it — use
   * `sessionTitle()` (lib/title.ts), never a field directly.
   */
  display_title?: string | null
  /** Context-window usage from the transcript tail; null when unknown (older CLIs omit it). */
  context?: ContextUsage | null
  /**
   * Subagents and background shells it runs (`fleet list --json` → `background`); null / absent =
   * none. With them a session whose main turn has ended is `idle`: it takes input.
   */
  background?: SessionBackground | null
  /** "Open in editor" link for the cwd (like Brief.editorUrl, without the git-root lookup). Older servers omit it. */
  editorUrl?: string | null
  /**
   * The session stack this session belongs to (`fleet list --json` → `stack`); null = in none.
   * Older CLIs omit the field entirely (undefined = this host knows no stacks).
   */
  stack?: StackRef | null
  /** The coding agent running it (`fleet list --json` → `harness`); older CLIs omit it (= claude). */
  harness?: HarnessId | string | null
  /** The model it runs, when known. */
  model?: string | null
  /** Absolute transcript path (Codex / pi only). */
  transcript?: string | null
  /**
   * The scheduled job run that started it (`fleet list --json` → `origin`, docs/cli.md → Jobs);
   * null = started by hand. Older CLIs omit it.
   */
  origin?: SessionOrigin | null
  /**
   * The GitHub identity (a GitHub App) it acts as on GitHub (`fleet list --json` → `gh_identity`,
   * docs/cli.md → GitHub identities); null = the user's own. Older CLIs omit it.
   */
  gh_identity?: string | null
  /** The app whose embedded Fleet panel started it (`fleet list --json` → `embed`, the pane's `@fleet_embed`); null / absent = none. */
  embed?: string | null
  /**
   * Why it started on a fallback harness (`claude → codex: session 92%`; `fleet list --json` →
   * `fallback`, the pane's `@fleet_fallback`, plain/internal/core/usage.plain).
   */
  fallback?: string | null
  /**
   * The git checkout its cwd is in (`fleet list --json` → `git`): branch (null = detached),
   * root, linked worktree or main checkout, GitHub `owner/name` of origin. Null outside one;
   * older CLIs omit it.
   */
  git?: { branch: string | null; root: string; linked: boolean; repo: string | null } | null
  /**
   * It reported its work finished (`fleet done`, `fleet list --json` → `done`) and was not
   * prompted since; null / absent = not done. Older CLIs omit it.
   */
  done?: SessionDone | null
  /**
   * `fleet snooze` (`fleet list --json` → `snooze`): set aside until `until` — Snoozed while it is
   * ahead, back in the list (marked) once it has passed; null / absent once prompted or cleared.
   * Older CLIs omit it.
   */
  snooze?: SessionSnooze | null
  /**
   * When the model last finished a turn (epoch ms, `fleet list --json` → `replied_at`); null /
   * absent when it has not replied. Older CLIs omit it.
   */
  replied_at?: number | null
  /** When its agent process started (epoch ms); older CLIs omit it. */
  started_at?: number | null
  /** When Ivan last opened it in a Fleet UI (`fleet read`, epoch ms); null when never. */
  read_at?: number | null
  /** The model replied since it was last opened (`fleet list --json` → `unread`). Older CLIs omit it. */
  unread?: boolean
  /** The host's voice operator (web/lib/operator.mjs): kept out of session lists. Older servers omit it. */
  operator?: boolean
  /** The inbox steward (the always-on bot `inbox-steward` that keeps the ledger); listed like any bot session. Older servers omit it. */
  steward?: boolean
}

/** `done` on a session row: when it was marked (epoch ms) and its one-line note. */
export interface SessionDone {
  at: number
  note?: string | null
}

/** `snooze` on a session row: when it was snoozed and until when (epoch ms). */
export interface SessionSnooze {
  at: number
  until: number
}

/** `origin` on a session row: the job and the run id (`<job>/<run>` in its tmux environment). */
export interface SessionOrigin {
  job: string
  run: string
}

/** The coding agents fleet drives — see docs/cli.md → Harnesses. */
export type HarnessId = 'claude' | 'codex' | 'pi'

/** GET /api/hosts/:host/harnesses → `harnesses[]` (`fleet harness list --json`). */
export interface HarnessInfo {
  id: HarnessId | string
  label: string
  command: string
  installed: boolean
  /** The picker; `id: ''` is the harness's own default. */
  models: ModelOption[]
  /** Reasoning-effort levels it takes, lowest first (older servers: absent). */
  efforts?: string[]
  /** `harnesses.<id>.model` / `.effort`: what a spawn uses when it picks none (Settings → Models). */
  defaultModel?: string | null
  defaultEffort?: string | null
}

/** PUT /api/hosts/:host/harness-defaults */
export interface HarnessDefaults {
  host?: string
  harness: HarnessId
  model: string | null
  effort: string | null
}

export interface HarnessesResponse {
  host: string
  harnesses: HarnessInfo[]
  /** GitHub identities a session spawned there can act as (config `ghIdentities`). Older servers omit it. */
  ghIdentities?: GhIdentity[]
}

/** A GitHub App a spawned session can act as on GitHub instead of the user. */
export interface GhIdentity {
  name: string
  /** The App's GitHub login, e.g. `my-app[bot]`. */
  login: string
}

/** `stack` on a session row. */
export interface StackRef {
  id: string
  label: string
  /** The stack's home host (where its StackBrief lives); older servers omit it (= the session's host). */
  host?: string
  /** The lead (orchestrator) member's session id; null / absent = no lead. */
  lead?: string | null
}

/** `context` on a session row — see plain/internal/core/discovery.plain. */
export interface ContextUsage {
  /** Prompt tokens of the last main-thread request (input + cache read + cache creation). */
  used: number
  /** Inferred window: 200000 or 1000000. */
  window: number
  /** Whole percent, rounded; may exceed 100. */
  pct: number
  model?: string | null
}

export interface SpawnDir {
  label: string
  path: string
}

/** One Settings → Start directories entry: a label and a directory per host (config `spawnDirs`). */
export interface SpawnDirEntry {
  label: string
  /** host name → directory on that host (absolute or `~/…`); a missing host = not offered there. */
  paths: Record<string, string>
  /** Allowed for spawns (e.g. an app's embedded panel) but not offered in the New session menu. */
  hidden?: boolean
  /** Keys this UI does not know: sent back unchanged. */
  [extra: string]: unknown
}

/** Whether the answering host's own path of one entry is a directory there (null: no path for it). */
export interface SpawnDirCheck {
  path: string
  /** Absolute, `~` expanded. */
  resolved: string
  exists: boolean
  isDir: boolean
}

/** GET/PUT /api/hosts/:host/spawn-dirs. */
export interface SpawnDirsResponse {
  host: string
  /** This host + every host in its config. */
  hosts: string[]
  spawnDirs: SpawnDirEntry[]
  /** Index-aligned with `spawnDirs`. */
  checks: (SpawnDirCheck | null)[]
  /** What the host offers now (`Host.spawnDirs`). */
  offered: SpawnDir[]
  /** Its hidden entries now (`Host.hiddenSpawnDirs`); older servers omit it. */
  hiddenSpawnDirs?: SpawnDir[]
  limits: { maxEntries: number; maxLabel: number; maxPath: number }
  /** PUT only: false for a dry run. */
  saved?: boolean
}

/** A PUT spawn-dirs 400: `errors[].index` into the list sent; `host` = that host's path cell. */
export interface SpawnDirsError {
  error: string
  errors: { index: number; field: 'label' | 'paths' | 'hidden' | 'list'; host?: string; error: string }[]
  checks: (SpawnDirCheck | null)[]
}

export interface Host {
  name: string
  ok: boolean
  error?: string
  fetchedAt?: number
  /** It missed the last reads: this is its last good entry (`fetchedAt`), `error` says why. Older servers omit it. */
  stale?: boolean
  /** `false`: that host runs no agent sessions (config `spawn: false`) — offer no spawn there. Absent = it does. */
  spawn?: false
  spawnDirs?: SpawnDir[]
  /** Start directories allowed for spawns but not offered (config `hidden: true`); absent when none. */
  hiddenSpawnDirs?: SpawnDir[]
  /** That host's home directory (expands a `~/…` path); older servers omit it. */
  home?: string
  /** That host's `web.uploads.maxMB` (null: none set); older servers omit it. */
  uploads?: { maxMB: number | null }
  /** Set when that host's server has a notes explorer (`web.notes.root`). */
  notes?: { name: string | null }
  /** The architecture maps this host builds (config `architectures`); absent when none. */
  architectures?: ArchitectureSummary[]
  /** A shared shed (config `hosts.<name>.shared`, as the serving host sees it): out of the default view, the Inbox and the waiting count. Older servers omit it. */
  shared?: boolean
  /** That host's load, when its server watches it (config `resources.enabled`); absent otherwise. */
  load?: HostLoad
  sessions: Session[]
}

/** A host's load verdict (web/lib/load.mjs): `hot` / `critical` hold new sessions there. */
export interface HostLoad {
  state: 'ok' | 'hot' | 'critical'
  /** When it went into this state (epoch ms). */
  since: number
  /** Why, e.g. `memory pressure warn`, `load 2.4× cores`; empty when ok. */
  reasons: string[]
  updatedAt: number
  /** New sessions allowed whatever the load until `until`; `held` is what the state would be. */
  override?: { until: number; held: 'ok' | 'hot' | 'critical' }
}

export type LoadLevel = 'ok' | 'hot' | 'critical'

/** What a host's sampler measured (macOS: `pressure` + swap; Linux: `psi`). */
export interface LoadSample {
  cores: number
  load1: number
  /** 5-minute load average (older servers: absent). */
  load5?: number
  /** The 5-minute average per core (older servers: the 1-minute one). */
  perCore: number
  pressure?: 'normal' | 'warn' | 'critical' | null
  /** macOS: free memory in % (`kern.memorystatus_level`). */
  freePct?: number | null
  swapUsedMb?: number | null
  psi?: { some: number | null; full: number | null } | null
}

/** `resources` in a host's config. */
export interface LoadSettings {
  enabled: boolean
  load: { hot: number; critical: number }
  /** macOS: free memory in % below which it is hot / critical. */
  memory: { hot: number; critical: number }
  psi: { hot: number; critical: number }
  enterSeconds: number
  criticalEnterSeconds: number
  exitSeconds: number
  /** DM the owner when this host goes critical and when it recovers. */
  alerts: boolean
  /** Hold new sessions while this many are working (0: no cap; older servers: absent). */
  maxBusy?: number
  /** While critical, deactivate sessions until it recovers. */
  relief?: boolean
  /** …a busy one only after this long critical (0: never). */
  reliefBusySeconds?: number
  /** …and, when memory is short, only one that uses at least this many MB (older servers: absent). */
  reliefMinMb?: number
  /** Outside processes relief restarts first (config only; older servers: absent). */
  processes?: { name: string; match: string; minMb: number; minCpu?: number; command?: string; cooldownMinutes?: number }[]
}

/** A session load relief deactivated (web/lib/relief.mjs). */
export interface ReliefAction {
  at: number
  /** null for an outside process it restarted (`status: 'process'`) or orphaned browsers it stopped (`status: 'browsers'`). */
  id: string | null
  name: string
  /** the session's status then, `process` or `browsers` */
  status: string
  rssMb: number
  cpu: number
}

/** GET /api/hosts/:host/load — Settings → Host load. */
export interface HostLoadView {
  host: string
  enabled: boolean
  settings: LoadSettings
  defaults: LoadSettings
  load:
    | (Omit<HostLoad, 'state'> & {
        state: LoadLevel
        level: LoadLevel
        latest: string[]
        sample: LoadSample | null
        error?: string
        /** Sessions working now and the cap (older servers: absent). */
        working?: { count: number; max: number }
        /** Present while the cap holds new sessions. */
        cap?: { reason: string }
        /** What relief deactivated in the last hour. */
        relief?: ReliefAction[]
      })
    | null
  /** This web server can be restarted from the UI (launchd / systemd brings it back). */
  restart: boolean
}

/** GET /api/hosts/:host/load/processes — what uses the machine. */
export interface HostProcesses {
  host: string
  sessions: { id: string | null; name: string; status: string | null; pid: number; processes: number; rssMb: number; cpu: number }[]
  others: { pid: number; name: string; rssMb: number; cpu: number }[]
  totalMb: number
  sessionsMb: number
}

/** GET /api/fleet — self first, then peers. */
export interface FleetResponse {
  self: string
  hosts: Host[]
  /** When the merged snapshot was built (epoch ms); absent on `?local=1`. */
  snapshotAt?: number
}

export interface QuickReply {
  label: string
  text: string
}

/** One New session model choice (`web.models`); id '' = no `--model`, Claude's default. */
export interface ModelOption {
  id: string
  label: string
}

/** GET /api/settings */
/** GET/POST /api/hosts/:host/focus: that host's `focus` session (Do Not Disturb + quit apps). */
/** A Slack link (web/lib/slack.mjs): a session follows one Slack thread / conversation until `until`. */
export interface SlackLink {
  id: string
  host: string
  session: string
  sessionName: string | null
  channel: string
  /** null: the whole channel / DM. */
  threadTs: string | null
  permalink: string
  /** A DM link: the person it is with (the app's DM with them). */
  dm: { user: string; name: string } | null
  task: string
  /** `mention`: woken when addressed (the rest goes along as context); `proactive`: sees every message. */
  mode: 'mention' | 'proactive'
  createdAt: number
  /** null: no end — it lasts until it is unlinked. */
  until: number | null
  /** How long it was linked for (null: no end): what Link again reuses. */
  minutes: number | null
  pending: number
  delivered: number
  replies: number
  /** Its session is not running (slept, closed, a reboot): the next message for it wakes it. */
  asleep?: boolean
  /** Being brought back (a restore): since when, tries, what holds it. */
  waking?: { since: number | null; tries: number; why: string | null } | null
  lastActive?: number | null
  /** Its own idle limit in minutes before the session sleeps (woken by the next event): null = the default (`connections.keep`), 0 = never. */
  keep: number | null
  /** What applies now (its own, else the default): minutes, null = never sleeps. */
  sleepsAfter: number | null
  endedAt: number | null
  endReason: string | null
  renewed?: boolean
}

/** A Veranda link (web/lib/veranda.mjs; opt-in): a session talks with the guests of one Veranda room until `until`. */
export interface VerandaLink {
  id: string
  host: string | null
  session: string
  sessionName: string | null
  room: string
  title: string | null
  /** The owner's instructions for the session. */
  note: string
  /** Where guests open Veranda (`veranda.url`). */
  url: string | null
  createdAt: number
  until: number
  minutes: number
  pending: number
  delivered: number
  replies: number
  /** What the room shows: the session's state as last mirrored. */
  state: 'busy' | 'idle' | 'waiting' | null
  /** Its session is not running (slept, closed, a reboot): the next guest message wakes it. */
  asleep?: boolean
  waking?: { since: number | null; tries: number; why: string | null } | null
  lastActive?: number | null
  /** Its own idle limit in minutes before the session sleeps (woken by the next event): null = the default (`connections.keep`), 0 = never. */
  keep: number | null
  /** What applies now (its own, else the default): minutes, null = never sleeps. */
  sleepsAfter: number | null
  endedAt: number | null
  endReason: string | null
}

/** GET /api/veranda: the bridge on `veranda.host` (proxied there). `configured: false`: no `veranda` section — nothing to show. */
export interface VerandaStatus {
  configured: boolean
  enabled: boolean
  host: string | null
  url?: string | null
  error?: string | null
  links: VerandaLink[]
  ended: VerandaLink[]
}

/** A GitHub link (web/lib/github.mjs): a session follows one pull request as the bridge's `gh` account. */
export interface GithubLink {
  id: string
  host: string
  /** The bridge that holds it, when several do (`github.bridges` / `productive.bridges`). */
  bridge?: string
  session: string
  sessionName: string | null
  repo: string
  number: number
  url: string
  title: string | null
  login: string
  /** Instructions from whoever linked it ('' = the work of this session). */
  task: string
  /** Its own idle limit in minutes before the session sleeps (woken by the next event): null = the default (`connections.keep`), 0 = never. */
  keep: number | null
  /** What applies now (its own, else the default): minutes, null = never sleeps. */
  sleepsAfter: number | null
  startedBy: string | null
  pending: number
  waking: boolean
  delivered: number
  asleep: boolean
  /** Asleep and waiting to be woken: since when (ms), and why — `load` (heavy load) or `room` (`github.spawn.max`). */
  heldSince?: number | null
  heldWhy?: 'load' | 'room' | null
  createdAt: number
  endedAt: number | null
  endReason: string | null
}

/** A review request waiting to start a session (§ghc.spawn-held). */
export interface GithubHeld {
  repo: string
  number: number
  url: string
  at: number
  why: 'load' | 'room'
  bridge?: string
}

/** GET /api/github: the bridge on `github.host` (proxied there). `enabled: false`: no bridge. */
export interface GithubStatus {
  enabled: boolean
  host: string | null
  /** Every bridge, when several: each one's state and account. */
  bridges?: { host: string; enabled: boolean; error?: string; login?: string | null; awake?: number | null; max?: number }[]
  /** The account the bridge acts as. */
  login?: string | null
  error?: string | null
  /** `github.spawn` as set; `max` caps the review sessions awake on the bridge's host. */
  spawn?: { max?: number } | null
  /** Review sessions awake on the bridge's host at its last tick (null before it). */
  awake?: number | null
  /** Review requests waiting to start a session. */
  held?: GithubHeld[]
  links: GithubLink[]
  ended: GithubLink[]
}

/** A Productive link (web/lib/productive.mjs): a session follows one task as the bridge's Productive account. */
export interface ProductiveLink {
  id: string
  host: string
  /** The bridge that holds it, when several do (`github.bridges` / `productive.bridges`). */
  bridge?: string
  session: string
  sessionName: string | null
  taskId: string
  number: string | null
  url: string
  title: string | null
  me: { id: string; name: string | null }
  /** Instructions from whoever linked it ('' = the work of this session). */
  task: string
  /** Its own idle limit in minutes before the session sleeps (woken by the next event): null = the default (`connections.keep`), 0 = never. */
  keep: number | null
  /** What applies now (its own, else the default): minutes, null = never sleeps. */
  sleepsAfter: number | null
  startedBy: string | null
  pending: number
  waking: boolean
  delivered: number
  asleep: boolean
  createdAt: number
  endedAt: number | null
  endReason: string | null
}

/** GET /api/productive: the bridge on `productive.host` (proxied there). `enabled: false`: no bridge. */
export interface ProductiveStatus {
  enabled: boolean
  host: string | null
  /** Every bridge, when several: each one's state and account. */
  bridges?: { host: string; enabled: boolean; error?: string; me?: { id: string; name: string | null } | null }[]
  /** The account (a person) the bridge acts as. */
  me?: { id: string; name: string | null } | null
  error?: string | null
  links: ProductiveLink[]
  ended: ProductiveLink[]
}

/** GET/PUT /api/connections/settings: what every connection does unless it says otherwise. */
export interface ConnectionsSettings {
  host: string
  /** Minutes a connected session idles before it sleeps; 0 = never. */
  keep: number
  defaultKeep: number
  /** The servers that run a bridge (each keeps its own copy of the setting). */
  bridges: string[]
  failed?: { host: string; error: string }[]
}

/** A link's duration: minutes, or `forever` (no end). */
export type SlackMinutes = number | 'forever'

/** GET /api/slack: the bridge on `slack.host` (proxied there). */
export interface SlackStatus {
  enabled: boolean
  host: string | null
  error?: string
  socket?: { connected: boolean; error: string | null }
  bot?: SlackBot | null
  /** This bridge's `slack.spawn` (a mention opens a session); null = off. */
  spawn?: SlackSpawn | null
  links: SlackLink[]
  ended: SlackLink[]
  /** With `slack.bridges`: every bridge (a host with its own Slack app). */
  bridges?: SlackBridge[]
}

export interface SlackBot {
  userId?: string
  name?: string | null
  team?: string | null
  url?: string | null
  error?: string
}

export interface SlackBridge {
  host: string
  enabled: boolean
  error?: string
  socket: { connected: boolean; error: string | null } | null
  bot: SlackBot | null
  spawn?: SlackSpawn | null
}

/**
 * `slack.spawn`: a mention of the app in a channel thread no session follows opens a session on
 * `host`, linked to the thread for `minutes`. `from`: 'anyone', user ids, or null = the owner only.
 */
export interface SlackSpawn {
  host: string
  dir?: string | null
  model?: string | null
  harness?: string | null
  ghIdentity?: string | null
  mode?: 'mention' | 'proactive' | null
  task?: string | null
  minutes: string | number
  from: 'anyone' | string[] | null
}

export interface FocusStatus {
  host: string
  active: boolean
  remainingMs: number
  /** Epoch ms (null when off, or on with an unknown end: started outside this server). */
  endsAt: number | null
  /** Always empty (kept for the API's shape). */
  apps: string[]
  /** Always false (kept for the API's shape). */
  stale: boolean
}

export interface Settings {
  apiVersion: number
  self: string
  hosts: string[]
  quickReplies: QuickReply[]
  /** `web.uploads.maxMB` of this server (older servers: absent). */
  uploads?: { maxMB: number | null }
  /** Voice prompts (POST /api/transcribe): this server has a transcription key (older servers: absent). */
  transcribe?: { enabled: boolean }
  /** Voice memos (/api/memos): stored on this server, transcribed with its key (older servers: absent). */
  memos?: { enabled: boolean }
  /** The New session model picker (older servers: absent → lib/models.ts defaults). */
  models?: ModelOption[]
  /** This server's notes explorer (older servers: absent). */
  notes?: { enabled: boolean; name?: string | null }
  /** The host whose `focus` CLI the Focus toggle drives (`web.focus.host`; null/absent: no toggle). */
  focus?: { host: string | null }
  /** Session stacks on this server (older servers: absent); `generate` = creating one calls `model`. */
  stacks?: { enabled: boolean; model?: string; generate?: boolean }
  /** Spoken replies (POST /api/speak): this server has the key (older servers: absent). */
  speak?: { enabled: boolean; voice?: string | null }
  /** The voice operator (GET/POST /api/operator) is available on this server (older servers: absent). */
  operator?: { enabled: boolean; hosts?: string[] }
  /** The optional features (GET /api/features) on this server (older servers: absent). */
  features?: Feature[]
  /** What this machine lacks (`no-config`) and the prompt for a coding agent to fix it (older servers: absent). */
  setup?: { problems: SetupProblem[]; prompt: string | null; docs?: string | null }
}

/** One thing this machine lacks (lib/setup.mjs on the server); the UI can only meet `no-config`. */
export interface SetupProblem {
  kind: 'no-config' | 'ui-not-built' | 'auth-token' | (string & {})
  path?: string
}

/** One optional feature (its page in Settings' Features group): its switch, what it needs, whether it runs here. */
export interface Feature {
  id: FeatureId
  label: string
  summary: string
  /** What it needs, as you'd set it up. */
  requires: string[]
  beta: boolean
  /** Switched on (`web.features.<id>`, absent = on). */
  enabled: boolean
  /** Its requirements are met on this server. */
  ready: boolean
  /** enabled && ready: the feature runs. */
  active: boolean
  /** The requirements this server still lacks. */
  missing: string[]
  /** What Settings can set for it (config keys) and what the config file has (older servers: absent). */
  settings?: FeatureSetting[]
  /** What switching it off does, here and to other features (older servers: absent). */
  whenOff?: string[]
}

/** One config key a feature can be set up with from its Settings page. */
export interface FeatureSetting {
  /** Dotted config key, e.g. `web.focus.start`. */
  key: string
  label: string
  kind: 'host' | 'text' | 'path' | 'command' | 'number'
  placeholder?: string
  hint?: string
  /** What the config file sets (null: unset). */
  value: string | number | null
}

export type FeatureId = 'inbox' | 'operator' | 'code' | 'dictation' | 'memos' | 'live' | 'brain' | 'focus' | 'beads' | 'lanes' | 'architectures' | 'stacks' | 'slack' | 'github'

/** GET /api/features. `restart`: the server can restart itself to apply a switch. */
export interface FeaturesResponse {
  host: string
  features: Feature[]
  restart: boolean
}

/** GET/POST /api/operator — this server's operator session (null until it shows in the fleet). */
export interface OperatorStatus {
  host: string
  dir: string
  session: Session | null
  /** POST: a new operator was started just now. */
  started?: boolean
  tmuxSession?: string | null
}

/** POST /api/transcribe — the recording as text. */
export interface TranscribeResponse {
  text: string
  model: string
}

/** POST /api/hosts/:host/uploads — the stored copy on that host. */
export interface UploadResponse {
  host: string
  /** Absolute path on `host`. */
  path: string
  name: string
  size: number
}

export type FileKind = 'markdown' | 'text' | 'image' | 'pdf' | 'other'

/** Composer autocomplete (GET …/sessions/:id/complete?kind=), listed on the session's host. */
export type CompleteKind = 'skills' | 'files' | 'brain'

export interface CompleteSkill {
  /** Without the slash: `deploy`, `p-dev:review`. */
  name: string
  description: string
  source: 'builtin' | 'user' | 'project' | 'plugin'
  argumentHint?: string
}

export interface CompleteBrainNote {
  /** What goes after `brain:` — the file name, or the path when two notes share it. */
  ref: string
  /** Relative to the brain root. */
  path: string
  title?: string
}

export interface CompleteResponse {
  host: string
  id: string
  kind: CompleteKind
  skills?: CompleteSkill[]
  /** .md / .plain files, relative to the session cwd. */
  files?: string[]
  /** kind=brain: false when the host has no ~/.brainrc. */
  available?: boolean
  notes?: CompleteBrainNote[]
  truncated?: boolean
}

/** One entry of POST …/sessions/:id/files/stat — a path mentioned in chat, resolved on the session's host. */
export interface FileStat {
  /** What was asked (`docs/a.md:12`). */
  input: string
  /** Absolute path on the host (resolved against the session cwd). */
  path: string
  /** Relative to the cwd when inside it, else `~/…`, else absolute. */
  rel?: string
  line?: number
  col?: number
  exists: boolean
  /** Outside $HOME / the cwd, or a secret store: never served. */
  forbidden?: boolean
  isFile?: boolean
  isDir?: boolean
  size?: number
  mtime?: number
  kind?: FileKind
}

export interface FileStatResponse {
  host: string
  id: string
  cwd: string | null
  home: string
  files: FileStat[]
}

/** POST …/files/plain: the PlainLang modules of a .plain file's checkout (else its directory). */
export interface PlainModulesResponse {
  host: string
  root: string
  /** absolute paths */
  files: string[]
  truncated: boolean
}

export interface FileOpenResponse {
  ok: true
  host: string
  path: string
  /** A runnable file was revealed in its folder instead of opened. */
  revealed: boolean
  command: string
}

export interface AutoNameRun {
  host?: string
  ok?: boolean
  at?: number
  ms?: number
  reason?: string
  dryRun?: boolean
  renamed?: { from: string; to: string }[]
  tmux?: string[]
  held?: string[]
  errors?: string[]
  error?: string
}

/** GET /api/health */
export interface Health {
  name: string
  version: string
  /** The commit this server's checkout runs (null: unknown; older servers omit it). */
  commit?: string | null
  committedAt?: string | null
  apiVersion: number
  self: string
  uptime: number
  now: number
  autoName: { enabled: boolean; intervalMinutes: number; lastRun: AutoNameRun | null }
}

/** GET /api/hosts/:host/sessions/:id/peek */
export interface PeekResponse {
  host: string
  id: string
  backend: Backend | string
  lines: number
  text: string
  capturedAt: number
}

export type MessageRole = 'user' | 'assistant' | 'system'
export type MessageKind = 'user' | 'assistant' | 'command' | 'system' | 'question' | 'scheduled'

/** One question of Claude's AskUserQuestion prompt. */
export interface Question {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string }[]
  /** No "Type something" row (the terminal's "Review your answers" screen). */
  noOther?: boolean
}

/** POST …/answer: one entry per question, in order (option indexes and/or typed text). */
export interface QuestionAnswer {
  options: number[]
  text?: string | null
}

export interface Message {
  role: MessageRole
  kind: MessageKind
  text: string
  ts?: number | null
  /** Assistant text that ends a turn; `false` = narration between tool calls. */
  final?: boolean
  /** kind 'command': the slash command / skill (`/p-dev:review`), or `!` for a shell command. */
  name?: string
  /** kind 'command': what was typed after the command, when anything was. */
  args?: string
  /** kind 'question': the AskUserQuestion tool call's id (what …/answer names); `screen:…` for a
   * prompt read off the terminal (Claude Code writes it to the transcript only once answered). */
  id?: string
  /** kind 'question': the prompt (`text` is its markdown rendering). */
  questions?: Question[]
  /** kind 'question': the answers, per question, once answered. */
  answers?: (string | null)[]
  /** kind 'question': dismissed (Esc, "Chat about this", interrupted). */
  declined?: boolean
  /** kind 'scheduled': when the task runs, in words (`every hour at :13`, `loop wake-up`). */
  schedule?: string
  /** kind 'user' / 'scheduled': typed (or fired) while Claude works, still in its queue (always last). */
  queued?: boolean
}

/** GET /api/hosts/:host/sessions/:id/messages */
export interface MessagesResponse {
  host: string
  id: string
  status: SessionStatus | string
  backend: Backend | string
  name?: string | null
  limit: number
  messages: Message[]
  total: number
  truncated: boolean
  updatedAt?: number | null
  capturedAt: number
  /** Prompts waiting for the run to end (the server's prompt queue); null / absent = none. */
  queue?: PromptQueue | null
}

export interface QueuedPrompt {
  id: string
  text: string
  createdAt: number
}

/** A session's prompt queue: one goes in per run, once the session is idle (never while it waits on you). */
export interface PromptQueue {
  items: QueuedPrompt[]
  /** Held for the run under way; clears itself when that run ends. */
  paused: boolean
  /** The paused run ended: waits for the next run to end (or Send now). */
  held: boolean
}

export type SessionKey = 'Enter' | 'Escape' | 'Up' | 'Down'

export interface SpawnRequest {
  /** Still accepted by the server; the UI leaves naming to the auto-namer. */
  name?: string
  dir?: string
  prompt?: string
  /** A `models` id; '' / absent = the harness's default. */
  model?: string
  /** Which coding agent to start; absent = claude. */
  harness?: HarnessId | string
  /** Act on GitHub as this identity (Claude only); absent = the user's own. */
  ghIdentity?: string
  /** Started from this app's embedded panel (the embed view's `app`): a label on the session. */
  embed?: string
  /** Start connected to Slack (only on `slack.host`): the prompt goes in with the link's intro. */
  slack?: { url: string; minutes: SlackMinutes; mode?: 'mention' | 'proactive'; task?: string }
  /** Start on `harness` even when its subscription is at its limit (config `usage`). */
  noFallback?: boolean
}

export interface SpawnResponse {
  ok: boolean
  host: string
  name: string
  dir: string
  tmuxSession: string
  command: string
  trusted: boolean
  /** The link, when the spawn asked for one. */
  slack?: SlackLink
  /** The harness it started on (the fallback's when `usage.fellBack`). */
  harness?: string
  /** Set when its subscription was at its limit: started on the fallback, or anyway. */
  usage?: { primary: string; note: string | null; fellBack: boolean } | null
}

export interface KillResponse {
  ok: true
  host: string
  id: string
  name?: string | null
  process: 'terminated' | 'killed' | 'gone' | 'skipped' | string
  terminal: string
}

/** POST /api/hosts/:host/sessions/:id/sleep → `fleet sleep`: ended, kept dormant until resumed. */
export interface SleepResponse {
  ok: true
  host: string
  id: string
  name?: string | null
  title?: string
  process: string
  terminal: string
  dormant?: DormantView | null
}

/** POST /api/hosts/:host/sessions/:id/snooze → `fleet snooze <id> (--until <ms> | --clear) --json`. */
export interface SnoozeResponse {
  ok: true
  host: string
  id: string
  name?: string | null
  title?: string
  cleared: boolean
  snooze: SessionSnooze | null
}

/** POST /api/hosts/:host/sessions/:id/read → `fleet read <id> --json` on the session's host. */
export interface ReadResponse {
  ok: true
  host: string
  id: string
  /** When it was marked read (epoch ms, the session host's clock). */
  readAt: number | null
}

/** POST /api/hosts/:host/sessions/:id/autoname → `fleet name <id> --apply --refresh` (409 when held). */
export interface RegenerateNameResponse {
  ok: boolean
  host: string
  id: string
  /** The new name; null when the model came back with the same one. */
  name: string | null
}

/** POST /api/hosts/:host/sessions/:id/rename → `fleet rename --json` (409 when held). */
export interface RenameResponse {
  ok: boolean
  host: string
  id: string
  /** `renamed` (confirmed), `sent` (typed, not reflected yet), `held` (nothing sent). */
  result: 'renamed' | 'sent' | 'held' | string
  title: string
  from?: string
  /** Why nothing was sent: `waiting` (on a permission prompt / question). */
  held?: 'waiting' | string | null
  tmux?: { renamed: boolean; from?: string | null; to?: string | null; note: string } | null
  message?: string
}

export interface OkResponse {
  ok: true
}

/** One member of a group: a session on a host (`id` = session_id, or String(pid) without one). */
export interface GroupMember {
  host: string
  id: string
  /** Set by servers that know session recovery: the session is dormant (a reboot left it, not resumed yet). */
  dormant?: boolean
}

/** A smart group of sessions (`fleet group`). Ids are stable across runs. */
export interface SessionGroup {
  id: string
  label: string
  description?: string | null
  /** `llm` (model-made) or `fallback` (grouped by repo). */
  source?: 'llm' | 'fallback' | string
  members: GroupMember[]
}

export interface GroupRun {
  at: number
  ms: number
  ok: boolean
  reason?: 'scheduled' | 'manual' | 'startup' | 'changes' | string
  mode?: 'noop' | 'incremental' | 'consolidate' | 'full' | 'fallback' | string
  modelCalls?: number
  classified?: number
  error?: string
  note?: string
}

/** GET /api/groups (and POST /api/groups/run). `enabled: false` → the UI groups by repo itself. */
export interface GroupsResponse {
  enabled: boolean
  /** The host that runs the grouping pass. */
  host: string | null
  intervalMinutes: number | null
  running: boolean
  /** Epoch ms of the last applied grouping state. */
  updatedAt: number | null
  lastRun: GroupRun | null
  groups: SessionGroup[]
  /** The lanes, in the configured order. Absent or empty: lanes are off (older server / not configured). */
  lanes?: SessionLane[]
  /**
   * False: the Lanes feature is switched off (web.features.lanes) on this server or on the grouping
   * host — `lanes` is then empty and lane edits are refused. Absent (older server): on.
   */
  lanesEnabled?: boolean
  error?: string
}

/**
 * How a session got into its lane: a configured rule, the model, the default lane, or pinned by
 * the user (`manual`: the classifier leaves it there until it is set back to auto).
 */
export type LaneSource = 'rule' | 'llm' | 'fallback' | 'manual'

export interface LaneMember {
  host: string
  id: string
  source: LaneSource | string
}

/** A lane (user-configured category, e.g. "My work" / "Reviewing"): every session is in exactly one. */
export interface SessionLane {
  id: string
  label: string
  description: string | null
  /** Exactly one lane is the default: where a session goes that no rule or model places. */
  default: boolean
  members: LaneMember[]
}

/** One rule of a lane (`grouping.lanes[].rules[]`): every field it sets must match; a lane matches when any rule does. */
export interface LaneRule {
  /** The session works on a pull request by the user (`mine`), someone else (`others`) or anyone (`any`). */
  pr?: 'mine' | 'others' | 'any' | string
  /** Text the first prompt contains. */
  prompt?: string
  /** Text the cwd contains. */
  cwd?: string
  /** Text the session's name or title contains. */
  name?: string
  /** The session's host, exactly. */
  host?: string
}

/** A lane as configured (`grouping.lanes[]`), without its members. */
export interface LaneConfig {
  id: string
  label: string
  description?: string | null
  default?: boolean
  rules?: LaneRule[]
}

/** GET/PUT /api/groups/lanes: `grouping.lanes` on the grouping host (Settings → Lanes). */
export interface LanesSettings {
  /** The grouping host, whose config holds the lanes. */
  host: string
  /** False: the Lanes feature is switched off (a PUT is refused). Absent (older server): on. */
  enabled?: boolean
  /** False: `grouping.lanes` is absent and the default lanes apply. */
  configured: boolean
  /** The lanes as the grouping pass reads them; [] = lanes off. */
  lanes: LaneConfig[]
  defaults: LaneConfig[]
  /** Parts of the stored value the CLI leaves out. */
  warnings: string[]
}

/** A 400 from PUT /api/groups/lanes: every problem, `path` like `lanes[1].rules[0].pr`. */
export interface LanesError {
  error: string
  errors?: { path: string; message: string }[]
}

/** A `## Resources` bullet of a session brief. `url` or `path` is set; `kind: null` = a hand-written line. */
export type BriefResourceKind = 'Origin' | 'PR' | 'Issue' | 'Artifact' | 'Spec' | 'File' | 'Git' | 'Branch' | 'Worktree' | 'Link'

export interface BriefResource {
  kind: BriefResourceKind | string | null
  label: string | null
  url: string | null
  /**
   * Relative to the session cwd when inside it, else `~/…`, else absolute (a branch name for the
   * legacy `Branch`; the repo / worktree root for `Git`).
   */
  path: string | null
  /** The bullet as written. */
  text: string
  /** `Git` only (null otherwise; older servers omit it): the branch, null when detached. */
  branch?: string | null
  /** `Git` only: true = a linked worktree, false = the main checkout (null: unknown / not Git). */
  linked?: boolean | null
  /** `PR` with a GitHub url only (older servers omit it): its state as the host's `gh` sees it; null = not known (yet). */
  prState?: 'draft' | 'open' | 'merged' | 'closed' | null
  /** `PR` only (older servers omit it): its head branch, null until known — the row's Review finds the worktree on it. */
  prBranch?: string | null
}

// --- Session stacks (GET/PUT/DELETE /api/hosts/:host/stacks/…) ------------------------------

/** One member of a stack (StackBrief frontmatter `members[]` + live data from discovery). */
export interface StackMember {
  session: string
  host: string
  /** The display title at the last sync (informational). */
  name: string | null
  /** ISO 8601. */
  added: string | null
  /** ISO 8601 once the session is gone; null while live. */
  closed: string | null
  /** Live right now (discovery at render time). */
  live?: boolean
  /** Dormant on its host (a reboot left it; resume it from the Dormant section). */
  dormant?: boolean
  status?: SessionStatus | string | null
  briefPath?: string | null
  briefExists?: boolean
}

/** `fleet stack show --json` (+ the server's `editorUrl`). */
export interface StackView {
  host: string
  id: string
  label: string
  /** Absolute path of the StackBrief on `host`. */
  path: string
  cwd: string | null
  absCwd: string | null
  created: string | null
  updated: string | null
  generatedAt: string | null
  editedAt: string | null
  /** The sentence every sibling's first prompt starts with (on the stack's home host). */
  contextLine: string
  /** The same for a sibling on another host (`fleet -H <home> stack …`); older CLIs omit it. */
  remoteContextLine?: string
  /** The lead (orchestrator) member's session id; null / absent = no lead. */
  lead?: string | null
  /** What a sibling is told about the lead after the context line (`stacks.siblingReports` on); null = nothing. */
  leadLine?: string | null
  members: StackMember[]
  /** The whole file, frontmatter included (what the editor edits). */
  markdown: string
  /** Without frontmatter. */
  body: string
  parsed: { summary: string; resources: BriefResource[]; notes: string }
  /** Open the stack's directory in the editor; null / absent = hide the button. */
  editorUrl?: string | null
}

/** POST …/stacks/:id/lead → the StackView plus whether the lead was told. */
export interface StackLeadResponse extends StackView {
  sent?: boolean
  warning?: string | null
}

/** GET/PUT /api/hosts/:host/stacks/settings — a prompt `null` = its default. */
export interface StackSettings {
  host: string
  leadPrompt: string | null
  leadPromptDefault: string
  siblingReports: boolean
  reportPrompt: string | null
  reportPromptDefault: string
}

/** GET /api/hosts/:host/stacks */
export interface StacksResponse {
  host: string
  stacks: StackView[]
}

/** The body of both stack spawn routes. */
export interface StackSpawnRequest {
  prompt?: string
  name?: string
  model?: string
  harness?: HarnessId | string
  /** Act on GitHub as this identity (Claude only); absent = the user's own. */
  ghIdentity?: string
  /** Label for a stack this spawn creates (the model's otherwise). */
  label?: string
  /** Start the sibling on this host (a peer of the stack's home; default: the home itself). */
  host?: string
  /** Where it starts: required with `host`, a path on that host. */
  dir?: string
}

/** POST …/sessions/:id/stack/spawn and …/stacks/:id/spawn. */
/** POST …/sessions/:id/stack/link and …/stacks/:id/add: the session to put in the stack, and the host it runs on. */
export interface StackLinkRequest {
  session: string
  host?: string
  label?: string
}

export interface StackLinkResponse {
  host: string
  stack: StackView
  /** A new stack was created around the source session (…/stack/link only). */
  created: boolean
  generated: boolean
}

export interface StackSpawnResponse {
  host: string
  stack: StackView
  /** A new stack was created around the source session. */
  created: boolean
  /** The StackBrief came from the model (false: the skeleton fallback). */
  generated: boolean
  spawn: Omit<SpawnResponse, 'host' | 'ok'> & { host?: string; ok?: boolean; model?: string | null }
}

/** A `## Todos` checkbox line. */
export interface BriefTodo {
  done: boolean
  text: string
}

/** @deprecated the section is `## Todos` now — use BriefTodo. */
export type BriefPlanItem = BriefTodo

/** GET/PUT /api/hosts/:host/sessions/:id/brief (`exists: false` = the empty skeleton, no file yet). */
export interface Brief {
  host: string
  id: string
  exists: boolean
  /** The whole file, frontmatter included. */
  markdown: string
  parsed: {
    summary: string
    resources: BriefResource[]
    /** Older servers omit it — fall back to `plan`. */
    todos?: BriefTodo[]
    /** @deprecated alias of `todos` (same array), kept for one release. */
    plan: BriefTodo[]
  }
  /** ISO 8601 (frontmatter), null when never written. */
  updated: string | null
  editedAt: string | null
  generatedAt: string | null
  generatedThrough: number
  generating: boolean
  /** Background generation is on for that host (`web.briefs.enabled`). */
  enabled: boolean
  /** The first prompt for a new session that continues this one. */
  continuePrompt: string
  /** The session's directory on its host, absolute (no `~`); null when unknown. Older servers omit it. */
  absCwd?: string | null
  /** The git checkout root (repo or linked worktree) containing absCwd, absolute; null outside git. */
  gitRoot?: string | null
  /** VS Code in Fleet for gitRoot (else absCwd); null / absent = off (web.code). */
  codeUrl?: string | null
  /** `web.editor` of the server that answered: which editor `editorUrl` opens; null = hide the button. */
  editor?: 'vscode' | 'cursor' | null
  /**
   * `vscode://file/<path>` for a session on the answering server's host, or
   * `vscode://vscode-remote/ssh-remote+<alias><path>` for another host (`cursor://…` alike);
   * gitRoot preferred over absCwd. null: no editor, no path, or no ssh alias for that host.
   */
  editorUrl?: string | null
  /** The git checkouts the session works in (its cwd's first, then those of its files). Older servers omit it. */
  worktrees?: BriefWorktree[]
}

/** One checkout in Brief.worktrees. */
export interface BriefWorktree {
  /** The checkout root on the session's host, absolute. */
  path: string
  /** `path` with `~` for the home dir. */
  display: string
  /** null when detached. */
  branch: string | null
  /** true = a linked worktree, false = the main checkout. */
  linked: boolean
  /** The GitHub `owner/name` of its origin (null: none / not GitHub). Older servers omit it. */
  repo?: string | null
  /** "Open in editor" link for `path` (see Brief.editorUrl); null = no button. */
  editorUrl?: string | null
  /** VS Code in Fleet for `path` (`/code/<host>/?folder=…`, relative to the server); null / absent = off. */
  codeUrl?: string | null
}

/** POST …/brief/regenerate (202). */
export interface BriefRegenerateResponse {
  host: string
  id: string
  started: boolean
  queued: boolean
  generating: true
}

// --- Notes explorer (GET /api/hosts/:host/notes/*) ------------------------------------------

export type NoteKind = 'markdown' | 'text' | 'image'

export interface NoteEntry {
  /** Root-relative, `/`-separated. */
  path: string
  kind: NoteKind
  size: number
  mtime: number
  /** Markdown: frontmatter `title`, else the first `# heading`, else the file name. */
  title?: string
  /** Had age-encrypted blocks (withheld by the server). */
  encrypted?: boolean
}

export interface NotesTree {
  host: string
  name: string
  /** Display path (`~/…`). */
  root: string
  rootAbs: string
  searchEngine: 'builtin' | 'command'
  files: NoteEntry[]
  truncated: boolean
  scannedAt: number
  editorUrl: string | null
}

export interface NoteMatch {
  /** 1-based; null when the search command gave no line numbers. */
  line: number | null
  text: string
  /** [start, end) of each match in `text`. */
  ranges: [number, number][]
}

export interface NoteHit {
  path: string
  kind: NoteKind
  title: string
  mtime: number
  score: number
  matches: NoteMatch[]
  more: number
}

export interface NotesSearch {
  host: string
  q: string
  engine: 'builtin' | 'command'
  /** The search command failed and the built-in search answered instead. */
  fallback?: string
  results: NoteHit[]
  total: number
  ms: number
}

export interface NoteFile {
  host: string
  path: string
  abs: string
  kind: NoteKind
  size: number
  mtime: number
  title: string
  encrypted: boolean
  /** Frontmatter, in file order. */
  meta: [string, string | string[]][]
  body: string
  /** The line `body` starts on. */
  bodyLine: number
  text: string
  editorUrl: string | null
}

// --- Subscription usage (GET /api/hosts/:host/usage → `fleet usage --json`) -------------------

export interface UsageAccount {
  uuid: string | null
  email: string | null
  organization: string | null
  /** `pro`, `max`, `team`, `enterprise`, … */
  plan: string | null
  tier: string | null
  /** e.g. `Team · Max 5x`. */
  plan_label: string | null
}

export interface UsageLimit {
  /** `session`, `weekly_all`, `weekly_scoped`, … */
  kind: string
  /** `session` | `weekly`. */
  group: string
  label: string
  /** The model a scoped limit counts (`Fable`, `Opus`, …). */
  model: string | null
  /** 0–100 (may exceed 100). */
  percent: number
  /** `normal`, `warning`, `critical`, … (open set). */
  severity: string
  resets_at: string | null
  /** The limit currently binding. */
  active: boolean
}

export interface UsageExtra {
  enabled: boolean
  used: number | null
  limit: number | null
  currency: string | null
  percent: number | null
  /** Prepaid credits left (OpenAI). */
  balance?: number | null
}

/** One subscription's read: Claude's at the top level, the ChatGPT plan Codex uses under `openai`. */
export interface UsageRead {
  /** `claude` | `openai` (absent from older servers: Claude). */
  provider?: string
  account: UsageAccount | null
  limits: UsageLimit[]
  extra_usage: UsageExtra | null
  /** RFC 3339: when the numbers were read from Anthropic. */
  fetched_at: string
  /** A refresh failed; these are the last good numbers. */
  stale: boolean
  /** With `stale`: why the refresh failed. With no `limits`: why there are none. */
  error: string | null
}

/** One subscription's verdict in a usage check (core/fallback.rs). */
export interface UsageProviderState {
  provider: 'claude' | 'openai' | string
  exhausted: boolean
  reasons: string[]
}

/** `GET …/usage/check`: where a new session of `primary` would start now. */
export interface UsageCheck {
  host?: string
  enabled: boolean
  primary: string
  harness: string
  model: string | null
  fellBack: boolean
  note: string | null
  hold: string | null
  primaryState: UsageProviderState
  fallback: { harness: string; usable: boolean; whyNot?: string; state: UsageProviderState } | null
  overrideUntil?: number | null
}

/** Config `usage` (Settings → Usage). */
export interface UsageFallbackSettings {
  enabled: boolean
  fallback: Record<string, string | null>
  limits: { session: number; weekly: number; paceMargin: number }
}

/** Settings → Usage, one host's. */
export interface UsageFallbackView {
  host: string
  settings: UsageFallbackSettings
  defaults: UsageFallbackSettings
  overrideUntil: number | null
  checks: Record<string, UsageCheck | { error: string }>
  spawn: boolean
}

export interface UsageResponse extends UsageRead {
  host: string
  /** The ChatGPT subscription Codex is logged in with on this host (absent: none). */
  openai?: UsageRead | null
}

/** A Claude session inside a dormant entry (`fleet restore --json`). */
export interface DormantSession {
  sessionId: string
  name: string | null
  title: string | null
  cwd: string | null
}

/** One dormant tmux session (`kind: tmux`) or lone Claude session (`kind: claude`) a reboot left. */
export interface DormantView {
  kind: 'tmux' | 'claude' | string
  /** What `fleet restore <target>` takes: the tmux name, or the full session id. */
  target: string
  /** The tmux name, or the Claude title. */
  name: string
  /** When it went down (ISO). */
  since: string | null
  windows: number
  panes: number
  sessions: DormantSession[]
  /** Put to sleep on purpose (Sleep in the app, `fleet sleep`), not left by a reboot: Resume all skips it. */
  slept?: boolean
  /**
   * Why it ended (servers / CLIs that record it): paused (Pause in the app), asleep (a connection's
   * idle sleep — its next event wakes it), relief (load relief), reboot; closed (Close in the app),
   * auto (Fleet closed it: a merged PR, a bot run), exited (it ended on its own: /exit, a crash).
   */
  reason?: string
  /** The closer's note: `PR #12 merged`, `Slack: a mention wakes it`. */
  reasonNote?: string | null
}

/**
 * One recently closed entry (ended within a boot: Close, kill, /exit): a DormantView (`since` =
 * `closedAt`) + `tmuxSession` when a Claude session's tmux pane outlived it (it resumes in a new
 * window there). Never part of Resume all, never on the Board.
 */
export interface ClosedView extends DormantView {
  closedAt: string | null
  tmuxSession?: string
}

/** GET /api/hosts/:host/dormant/messages?session=…: a dormant or closed session's conversation (Peek). */
export interface DormantMessagesResponse {
  host: string
  id: string
  name: string | null
  title: string | null
  cwd: string | null
  state: 'dormant' | 'closed' | string
  target: string | null
  since: string | null
  limit: number
  messages: Message[]
  total: number
  truncated: boolean
  updatedAt?: number | null
  capturedAt: number
}

/** GET /api/hosts/:host/dormant. */
export interface DormantResponse {
  host: string
  bootId: string | null
  dormant: DormantView[]
  /** Recently closed sessions (servers / CLIs that know them). */
  closed?: ClosedView[]
}

export interface RestoredEntry {
  kind: string
  from: string
  /** The tmux session it now lives in. */
  session: string
  renamed: boolean
  windows: number
  panes: number
  launched: { sessionId: string; title: string | null; line: string }[]
  warnings: string[]
  commands: string[]
  dryRun: boolean
}

/** POST /api/hosts/:host/dormant/restore. 409 `{ error, candidates }` when the target is ambiguous. */
export interface RestoreResponse {
  host: string
  restored: RestoredEntry[]
  failed: { target: string; error: string }[]
}

/** POST /api/hosts/:host/dormant/forget. */
export interface ForgetResponse {
  host: string
  forgotten: string[]
}

// --- Git repos (Settings → Git repos; GET/PUT /api/hosts/:host/repos → `fleet repos`) -----------

/** Config `repos` on one host (defaults filled in). Keys of `overrides` / `exclude`: a dir name or a `~/…` path. */
export interface ReposSettings {
  roots: string[]
  /** `30m` / `12h` / `7d`. */
  every: string
  overrides: Record<string, string>
  exclude: string[]
}

export type RepoOutcome = 'updated' | 'current' | 'ahead' | 'diverged' | 'blocked' | 'busy' | 'noUpstream' | 'noRemote' | 'fetchFailed'

/** One row of `fleet repos --json --all`. */
export interface RepoRow {
  name: string
  /** `~/…` */
  path: string
  /** Sync interval in seconds. */
  every: number
  excluded: boolean
  due: boolean
  branch: string | null
  upstream?: string | null
  ahead: number
  behind: number
  dirty: number
  busy?: string | null
  lastAttempt?: number | null
  lastFetch?: number | null
  outcome?: RepoOutcome | null
  detail?: string | null
}

export interface ReposResponse {
  host: string
  settings: ReposSettings
  repos: RepoRow[]
  /** Listing the repos failed (the settings are still there). */
  error: string | null
  service: { installed: boolean; supported: boolean; tickMinutes: number }
  /** PUT only. */
  saved?: boolean
}

/** One result of `fleet repos sync --json`. */
export interface RepoSyncResult {
  name: string
  path: string
  branch?: string | null
  outcome: RepoOutcome
  pulled: number
  defaultBranch?: { branch: string; pulled: number }
  detail?: string
}

/** A `fleet prs` column id (docs/cli.md → Pull requests). */
export type PrColumnId = 'unseenMentions' | 'waitingOnMe' | 'reviewMine' | 'readyToMergeMine' | 'draftMine' | 'waitingOnAuthor'

export interface PrColumn {
  id: PrColumnId
  title: string
  count: number
}

export interface PullRequest {
  column: PrColumnId
  owner: string
  repo: string
  number: number
  title: string
  url: string
  author: string
  draft: boolean
  /** ms epoch */
  createdAt: number
  updatedAt: number
  additions: number
  deletions: number
  changedFiles: number
  size: 'XS' | 'S' | 'M' | 'L' | 'XL'
  baseBranch: string
  headBranch: string
  headOid: string | null
  reviewDecision: 'approved' | 'changesRequested' | 'reviewRequired' | null
  checks: 'success' | 'failure' | 'error' | 'pending' | 'expected' | null
  comments: number
  requestedReviewers: string[]
  myReview: { state: string; at: number | null; newCommits: boolean } | null
  /** The latest @mention of you by someone else; unseen → the PR is in `unseenMentions`. */
  mention?: PrMention
  /** How long it has waited, by its column's thresholds (absent from older servers). */
  rotting?: PrRotting
  /** Where the repo / head branch is checked out on the answering host. */
  /** `editorUrl`: "Open in VS Code / Cursor" for the worktree, from the server the browser asked (null: no link). */
  local?: { repoPath: string; worktree: string | null; editorUrl?: string | null }
  /** Productive task ids its description / title links to (absent from older servers). */
  tasks?: string[]
}

export type PrRotting = 'fresh' | 'warming' | 'stale' | 'rotting' | 'critical'

export interface PrMention {
  /** ms epoch */
  at: number
  author: string
  /** The comment / review it was said in. */
  url: string
  /** The line with the mention, shortened. */
  excerpt: string
  /** You commented or reviewed after it. */
  answered: boolean
  /** Answered, or marked seen after it. */
  seen: boolean
}

/** GET /api/hosts/:host/prs */
export interface PrsResponse {
  host: string
  user: string
  scope: string
  fetchedAt: number
  stale: boolean
  error: string | null
  truncated: boolean
  columns: PrColumn[]
  prs: PullRequest[]
}

/** A `fleet tasks` column id (docs/cli.md → Tasks). */
export type TaskColumnId = 'due' | 'inProgress' | 'toDo'

export interface TaskColumn {
  id: TaskColumnId
  title: string
  count: number
}

export type TaskStatusCategory = 'notStarted' | 'started' | 'closed'

/** A workflow status (a stage in a project's task workflow). */
export interface TaskStatus {
  id: string
  name: string
  category: TaskStatusCategory | string
  position: number
}

/** One of your open Productive tasks (`fleet tasks --json` → `tasks[]`). */
export interface Task {
  id: string
  /** The project-scoped number (`#123`). */
  number: string
  title: string
  url: string
  column: TaskColumnId
  project: { id: string; name: string }
  taskList: string | null
  status: TaskStatus
  /** Key into `TasksResponse.statuses`: the statuses it can move to. */
  workflowId: string
  /** `YYYY-MM-DD` */
  dueDate: string | null
  startDate: string | null
  /** ms epoch */
  createdAt: number
  updatedAt: number
  lastActivityAt: number | null
  todos: number
  openTodos: number
  tags: string[]
  /** Plain-text excerpt of the description ('' when none). */
  description: string
}

/** GET /api/hosts/:host/tasks */
export interface TasksResponse {
  host: string
  user: { id: string; name: string }
  organization: { id: string; name: string; slug: string }
  fetchedAt: number
  stale: boolean
  error: string | null
  truncated: boolean
  columns: TaskColumn[]
  tasks: Task[]
  /** workflow id → its statuses. */
  statuses: Record<string, TaskStatus[]>
}

/** POST /api/hosts/:host/tasks/spawn */
/** A session started later (`fleet schedule --json`): at a time, or on a task's start date. */
export interface ScheduledEntry {
  id: string
  /** ms epoch; null while a linked task has no start date. */
  at: number | null
  /** `HH:MM` on the task's start date (task-linked only). */
  time?: string
  task?: { id: string; number: string; title: string; url: string; startDate: string | null; checkedAt: number }
  dir: string
  prompt: string
  name: string | null
  model: string | null
  harness: string
  ghIdentity: string | null
  createdAt: number
  state: 'pending' | 'started' | 'skipped' | 'missed' | 'failed' | 'cancelled'
  reason: string | null
  firedAt: number | null
  tmuxSession: string | null
}

export interface ScheduleResponse {
  host: string
  entries: ScheduledEntry[]
}

export interface ScheduleAddBody {
  /** When: `2026-10-29T07:30`, `tomorrow 09:00`, `in 2h` — or `task` (+ `time`) instead. */
  at?: string
  task?: string
  time?: string
  dir: string
  prompt?: string
  name?: string
  model?: string
  harness?: string
  ghIdentity?: string
}

export interface TaskSpawnResponse {
  host: string
  task: Task & { contextLine: string }
  spawn: SpawnResponse
}

/** A PR checked out in a worktree (`fleet pr checkout --json`). */
export interface PrWorktree {
  owner: string
  repo: string
  number: number
  title?: string
  url?: string
  headBranch?: string
  baseBranch?: string
  /** The local branch (`pr-<n>` for a fork's PR). */
  branch: string
  path: string
  repoPath?: string
  /** Made by this call (false: it was already checked out). */
  created: boolean
  contextLine: string
  /** "Open in VS Code / Cursor" for `path` (null: no link). */
  editorUrl?: string | null
}

/** POST /api/hosts/:host/prs/spawn */
/** POST prs/approve · prs/sync: where the PR is in that host's cached list now. */
export interface PrUpdateResponse {
  host: string
  pr: string
  /** It was in the cached list. */
  cached: boolean
  /** Its column now; null: no longer listed. */
  column: PrColumnId | null
}

export interface PrSpawnResponse {
  host: string
  worktree: PrWorktree
  spawn: SpawnResponse
}

/** A job run's outcome (docs/cli.md → Jobs). Unknown strings are possible from newer CLIs. */
export type JobOutcome = 'spawned' | 'skipped' | 'missed' | 'failed'

/** A session a run started (`parent`: the tmux session of the job session that spawned it; null = the run's first). */
export interface JobRunSession {
  tmuxSession: string
  name?: string | null
  parent: string | null
  /** Epoch ms. */
  at: number
  closedAt: number | null
}

export interface JobRun {
  id: string
  trigger: 'schedule' | 'manual' | string
  startedAt: number
  slot: number | null
  outcome: JobOutcome | string
  reason: string | null
  promptFile: string | null
  sessions: JobRunSession[]
  /** A GitHub-triggered run (`trigger: 'github'`): the branch it is about; `goneAt` once deleted. */
  subject?: { kind: string; repo: string; branch: string; sha: string; url: string; goneAt: number | null }
}

/** A GitHub bot's poll state (`fleet bots --json` → `github`). */
export interface JobGithubState {
  lastPoll: number | null
  lastOk: number | null
  nextPoll: number | null
  error: { kind: string; message: string; at: number } | null
  rateRemaining: number | null
  branches: Record<
    string,
    { sha: string; outcome: string; run: string | null; tmuxSession: string | null; reason: string | null }
  >
}

/** A live session of a job (`fleet jobs --json` → `live[]`). */
export interface JobLive {
  run: string | null
  sessionId: string
  tmuxSession: string | null
  status: string
  title: string | null
}

/** One job (`fleet jobs --json` / `fleet jobs show <name> --json`) plus the host it lives on. */
export interface Job {
  host?: string
  name: string
  schedule: string
  /** The schedule in plain English ("Every day at 07:00"); absent from an older CLI. */
  scheduleText?: string
  enabled: boolean
  dir: string
  harness: string
  model: string | null
  command: string | null
  /** Seconds; null = never. */
  keep: number | null
  /** Seconds after the session reported itself done (`fleet done`) that it is closed; null = never. Absent from an older CLI. */
  closeDone?: number | null
  /**
   * A file prompt's `abs`: the path on the job's host (`~` expanded); `root`: its git checkout,
   * else its directory. `editorUrl` opens the file in the editor, `rootEditorUrl` the root (null
   * without an editor or an ssh alias). All absent from older servers.
   */
  prompt:
    | { inline: string }
    | { file: string; abs?: string; root?: string; editorUrl?: string | null; rootEditorUrl?: string | null }
    | null
  /** Epoch ms; null when paused (or the schedule never fires). */
  nextRun: number | null
  lastSlot: number | null
  /** A bot started by a trigger instead of a schedule (`schedule` is then empty). */
  on?: { github?: { repo: string; branch: string; every: number; backfill: boolean } } | null
  github?: JobGithubState | null
  /** Newest first: the latest one from the list, every kept run from `show`. */
  runs: JobRun[]
  live: JobLive[]
}

/** GET /api/hosts/:host/jobs */
export interface JobsResponse {
  host: string
  jobs: Job[]
}

/** POST /api/hosts/:host/jobs/:name/run */
export interface JobRunResponse {
  host: string
  name: string
  output: string
}

/** POST /api/hosts/:host/jobs/:name/enabled */
export interface JobRetentionResponse {
  host: string
  name: string
  output: string
  job: Job | null
}

export interface JobEnabledResponse {
  host: string
  name: string
  enabled: boolean
  output: string
  job: Job | null
}

/** One voice memo in GET /api/memos (newest first). */
export interface MemoSummary {
  /** The markdown file's name without `.md`. */
  id: string
  title: string
  /** ISO with offset, when recording started. */
  created: string | null
  durationSec: number | null
  /** `partial`: a segment is not transcribed yet (POST …/retry). */
  status: 'done' | 'partial'
  words: number
  preview: string
  /** A meeting's session (frontmatter `session: host/id`), null for a plain memo (older servers: absent). */
  session?: MeetingSession | null
}

/** The session a meeting recording is linked to. */
export interface MeetingSession {
  host: string
  id: string
}

/** GET /api/memos/recordings/:rec — a recording as it is now (the live transcript). */
export interface MeetingRecording {
  rec: string
  session: MeetingSession | null
  /** Segments the session has had. */
  sent: number
  /** The memo it was saved as, once finished. */
  memo: string | null
  /** `text` null: not transcribed (yet); `error`: why it failed. */
  segments: { n: number; at: number; text: string | null; error: string | null }[]
}

/** PUT /api/memos/recordings/:rec/session */
export interface MeetingLinkResponse {
  rec: string
  session: MeetingSession
  sent: number
}

export interface MemosResponse {
  /** Where the markdown files live on the server. */
  dir: string
  memos: MemoSummary[]
}

/** GET/PUT /api/memos/:id, POST …/finish, POST …/retry. */
export interface Memo extends MemoSummary {
  /** The markdown body (the transcript, plus anything added to the file since). */
  transcript: string
  /** Absolute path of the file on the server. */
  path: string
}

/** PUT /api/memos/recordings/:rec/segments/:n — the audio is stored even when transcription failed. */
export interface MemoSegmentResponse {
  stored: true
  transcribed: boolean
  error?: string
}

// --- diff reviewer (GET …/sessions/:id/diff) -------------------------------------------------

export interface DiffLine {
  /** ' ' context, '+' added, '-' removed */
  t: ' ' | '+' | '-'
  /** old / new line number; null on the side the line is not on */
  o: number | null
  n: number | null
  text: string
  noEol?: boolean
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** the function / section git names after @@ */
  section: string
  lines: DiffLine[]
}

export interface DiffFile {
  path: string
  oldPath: string | null
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied'
  binary: boolean
  additions: number
  deletions: number
  truncated: boolean
  hunks: DiffHunk[]
  /** a PlainLang (.plain) spec: its whole text at the base and now (null: not there, or too big) */
  plain?: { old: string | null; new: string | null }
  /** from a lite list: the lines are not here yet (`hunks` empty) — fetch them with diffFiles */
  lazy?: boolean
  /** a lite list's blob ids of both sides: the same sig is the same diff */
  sig?: string
}

export interface DiffResponse {
  host: string
  id: string
  root: string
  branch: string | null
  head: string | null
  base: { ref: string | null; sha: string }
  tree: string
  /** pass back as `since`: unchanged → `{ unchanged: true }` without `files` */
  fingerprint: string
  unchanged: boolean
  files?: DiffFile[]
  stats?: { files: number; additions: number; deletions: number }
  truncated?: boolean
}

// --- diff reviewer threads (…/sessions/:id/review) ------------------------------------------

export interface ReviewReply {
  text: string
  ts: number | null
  final: boolean
}

/** One comment or follow-up in a thread and the session's answer to it. */
export interface ReviewEntry {
  body: string
  /** null while a draft */
  sentAt: number | null
  /** draft → sent (typed, not in the transcript yet) → queued → working → done */
  state: 'draft' | 'sent' | 'queued' | 'working' | 'done'
  replies: ReviewReply[]
  turnTs?: number
}

export interface ReviewThread {
  id: string
  /** the checkout the path is in (null: comments made before the reviewer knew several) */
  root?: string | null
  /** `owner/repo#n`: on a PR with no worktree here (the entry `pr:<ref>`) */
  pr?: string
  /** how the prompt named the file (relative to the session cwd) */
  display?: string
  path: string
  side: 'new' | 'old'
  start: number
  end: number
  /** the selected lines when the comment was made */
  code: string[]
  base: string | null
  createdAt: number
  status: 'draft' | 'sent'
  resolved: boolean
  reviewId: string | null
  entries: ReviewEntry[]
}

export interface ReviewState {
  host: string
  id: string
  threads: ReviewThread[]
  reviews: { id: string; body: string; sentAt: number; threads: string[] }[]
  drafts: number
}

export interface ReviewAnchor {
  root: string | null
  /** `owner/repo#n`: a comment on a PR with no worktree here */
  pr?: string
  path: string
  side: 'new' | 'old'
  start: number
  end: number
  code: string[]
}

/** A side question about the diff (POST …/ask, GET /asks/:id): a read-only fork of the session, kept in memory on its host only. */
export interface SideAsk {
  id: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  question: string
  /** `path:start–end` of the selection, or null */
  label: string | null
  /** the answer so far (markdown); the final answer once done */
  text: string
  /** the tool it is using right now (`Read`, `Grep`), or null */
  activity: string | null
  error: string | null
  costUsd: number | null
  /** asked in a fork of the session (it knew the conversation) */
  forked: boolean
  startedAt: number
  endedAt: number | null
}

/** One checkout in GET …/diffs: the session's cwd checkout first, then those of the files it worked on. */
export interface DiffRepo {
  root: string
  /** relative to the session cwd when inside it, else ~/… */
  label: string
  branch?: string | null
  head?: string | null
  base?: { ref: string | null; sha: string }
  tree?: string
  fingerprint?: string
  files?: DiffFile[]
  stats?: { files: number; additions: number; deletions: number }
  truncated?: boolean
  /** the checkout could not be read (a removed worktree) */
  error?: string
  /** `worktree`: a checkout the session works in (live, uncommitted included); `pr`: a PR of the session with no worktree here, diffed from a clone */
  source?: 'worktree' | 'pr'
  /** the entry's id when it is not its root (`pr:owner/repo#n` for a `pr` entry) */
  key?: string
  /** the GitHub `owner/name` of its origin (null: not on GitHub / unknown) */
  remote?: string | null
  /** the PR on its branch (null: none; absent: older server) */
  pr?: ReviewPr | null
  /** a `pr` entry whose refs are being fetched for the first time: no files yet (the next poll has them) */
  pending?: boolean
  /** a checkout only: what it has that is not committed / not pushed yet (null: unknown) */
  local?: { uncommitted: number | null; unpushed: number | null }
}

/** The PR a review entry belongs to, as the host's `gh` sees it. */
export interface ReviewPr {
  owner: string
  repo: string
  number: number
  title: string
  url: string
  state: 'draft' | 'open' | 'merged' | 'closed' | null
  headBranch: string | null
  baseBranch: string | null
  headOid: string | null
  /** the PR's description (markdown); absent from an older server */
  body?: string
}

export interface DiffsResponse {
  host: string
  id: string
  cwd: string | null
  /** pass back as `since`: unchanged → `{ unchanged: true }` without `repos` */
  fingerprint: string
  unchanged: boolean
  repos?: DiffRepo[]
}

/** What the change did to a spec map item, base against head. */
export type SpecMapStatus = 'added' | 'changed' | 'removed' | 'same'

/** Where a spec map item is: relative to its entry's root, at the head (or the base, for a removed one). */
export interface SpecMapAt {
  path: string
  line: number
  side: 'head' | 'base'
}

/** One entry of the spec map (GET …/spec-map), in the reviewer's order. */
export interface SpecMapRepo {
  /** `owner/name`, else the entry's label (`#2` … on a clash) */
  id: string
  label: string
  remote: string | null
  branch: string | null
  base: { ref: string | null; sha: string } | null
  pr: ReviewPr | null
  /** the entry's checkout root on its host ('' / null: none) */
  root?: string | null
  /** the diff entry's key when it is not its root (`pr:owner/repo#n`) */
  key?: string | null
  source?: 'worktree' | 'pr' | null
  modules?: number
  concepts?: number
  truncated?: boolean
  /** `.plain` files left out (over 512 KB, or past 2000 modules), at most 50 */
  skipped?: { path: string; bytes: number | null; reason: 'size' | 'count'; side: 'base' | 'head' }[]
  error?: string
  pending?: boolean
}

/** An import / requires a module names that no module has (at the head). */
export interface SpecMapBroken {
  kind: 'imports' | 'requires'
  name: string
  line: number
  /** the module it meant when the base had it (removed by the change); null: never existed */
  target: string | null
}

/** An agent's note on a spec map node or edge (the agent layer). */
export interface SpecMapNote {
  /** `n:<slug>` */
  id: string
  text: string
  why?: string
  /** the session that wrote it */
  author: string
  updatedAt?: number
}

/** What the agent layer adds as nodes: things the specs do not name. */
export type SpecMapAgentKind = 'service' | 'table' | 'external' | 'queue' | 'actor' | 'ui' | 'job' | 'concept' | 'other'

export interface SpecMapNode {
  /** `m:<repo>:<path>` / `c:<repo>:<Name>`; an agent's node `a:<slug>` */
  id: string
  /** `module` / `concept` from the specs; an agent node's own kind */
  kind: 'module' | 'concept' | SpecMapAgentKind
  /** the repo id (an agent node may have none: null) */
  repo: string | null
  name: string
  status: SpecMapStatus
  /** `spec`: built from the files; `agent`: the agent layer */
  source: string
  /** null for an agent node */
  at: SpecMapAt | null
  text: string
  oldText?: string
  /** a concept's defining module */
  module?: string
  exported?: boolean | string[]
  stats?: { concepts: number; specs: number }
  /** agent items: why it is there, and who added it */
  why?: string
  author?: string
  updatedAt?: number
  /** the agent layer's notes on it */
  notes?: SpecMapNote[]
  /** a module: imports / requires that point at no module */
  broken?: SpecMapBroken[]
  /**
   * A module of another repo the reviewed ones name but the review does not hold (plain-tools
   * providers convention: `providers/<name>/<module>`); `repo` null, `at` null. `fetched`: its
   * copy was in the checkout, so `text` is its description.
   */
  provider?: { name: string; repo: string; fetched: boolean }
}

export type SpecMapEdgeKind = 'defines' | 'refers' | 'uses' | 'imports' | 'requires' | 'agent'

export interface SpecMapEdge {
  id: string
  kind: SpecMapEdgeKind
  from: string
  to: string
  status: SpecMapStatus
  source: string
  crossRepo: boolean
  /** null for an agent edge */
  at: SpecMapAt | null
  /** `uses`: the specs (`#n`, `§x`) and sections that mention the concept */
  via?: string[]
  /** an agent edge: what the link means */
  label?: string
  why?: string
  author?: string
  updatedAt?: number
  notes?: SpecMapNote[]
  /** an imports / requires whose target the change removed while the head still names it */
  broken?: boolean
}

/** A labelled region of the agent layer (a bounded context, a subsystem). */
export interface SpecMapGroup {
  /** `g:<slug>` */
  id: string
  label: string
  kind: string | null
  /** node ids in the map */
  members: string[]
  /** member ids the map no longer has */
  missing: string[]
  status: SpecMapStatus
  source: string
  why?: string
  author: string
  updatedAt?: number
}

/** An agent item pointing at ids the map does not have: kept, not drawn. */
export interface SpecMapDangling {
  type: 'edge' | 'note' | 'group'
  id: string
  missing: string[]
  author?: string
  label?: string
  text?: string
}

/** The session the Map's Enrich button started. */
export interface SpecMapEnrich {
  host: string
  session: string | null
  tmuxSession: string | null
  startedAt: number
}

export interface SpecMapAnnotations {
  version: number
  rev: number
  updatedAt: number | null
  enrich: SpecMapEnrich | null
  counts: { groups: number; nodes: number; edges: number; notes: number }
  authors: string[]
  dangling: SpecMapDangling[]
  /** the layer's file is broken: shown empty; the next write sets it aside */
  corrupt?: { error: string; mtime: number | null }
}

export interface SpecMapResponse {
  host: string
  id: string
  version: number
  fingerprint: string
  unchanged: boolean
  repos?: SpecMapRepo[]
  nodes?: SpecMapNode[]
  edges?: SpecMapEdge[]
  stats?: { modules: number; concepts: number; edges: number; changed: number; crossRepo: number; providers?: number; broken?: number }
  /** the agent layer's groups (older servers: absent) */
  groups?: SpecMapGroup[]
  annotations?: SpecMapAnnotations
}

/** A PR as the reviewer sees it (GET …/prs/:owner/:repo/:n/diff, /notes). */
export interface PrReviewInfo {
  owner: string
  repo: string
  number: number
  title: string
  url: string
  author: string
  headBranch: string
  baseBranch: string
  headOid: string | null
  draft: boolean
  /** the PR's description (markdown); null when it could not be read, absent from an older server */
  body?: string | null
}

/** GET /api/hosts/:host/prs/:owner/:repo/:n/diff: the PR's diff from the host's clone, as one checkout. */
export interface PrDiffResponse extends Omit<DiffsResponse, 'id'> {
  id: null
  pr: PrReviewInfo
}

/** A review note on a PR without a session: a draft thread kept in Fleet; `posted` once it went to GitHub. */
export type PrNote = ReviewThread & { posted?: { url: string | null; at: number } | null }
export interface PrNotesState {
  host: string
  pr: PrReviewInfo
  threads: PrNote[]
  reviews: never[]
  /** notes not on GitHub */
  drafts: number
}

/** One source of GET /api/inbox — a missing key in `sources` means that source is off. */
export interface InboxSource {
  /** ms epoch of the last read */
  at: number | null
  ok: boolean
  error: string | null
  count: number
  /** slack: a poll is running now */
  running?: boolean
}

export type InboxHorizon = 'today' | 'tomorrow' | 'week' | 'later'
export type InboxEffort = 'quick' | 'medium' | 'deep'
export type InboxItemState = 'proposed' | 'open' | 'done' | 'dropped' | 'merged'
export type InboxActor = 'rule' | 'steward' | 'user' | 'session'
export type InboxEvidenceSource = 'github' | 'productive' | 'session' | 'slack' | 'email' | 'calendar' | 'meeting' | 'user'

/** One source fact behind an item (the ledger's :Evidence:). */
export interface InboxEvidence {
  ref: string
  source: InboxEvidenceSource
  title: string | null
  /** external link */
  url: string | null
  /** in-app hash route */
  href: string | null
  from: string | null
  /** ms epoch */
  at: number | null
  /** the source still reports it (github, productive, session, slack); null for the others */
  live: boolean | null
}

/** One thing the user has to do, kept in the inbox host's ledger until it is closed. */
export interface InboxItem {
  id: number
  state: InboxItemState
  title: string
  why: string | null
  horizon: InboxHorizon
  /** place within its horizon, lowest first */
  rank: number
  effort: InboxEffort
  minutes: number
  /** YYYY-MM-DD */
  due: string | null
  /** proposed items: the steward's 0–1 certainty */
  confidence: number | null
  evidence: InboxEvidence[]
  session: { host: string; tmuxSession: string; id: string | null; at: number } | null
  /** its session waits on the user */
  waiting: boolean
  createdAt: number
  updatedAt: number
  closedAt: number | null
  closedBy: InboxActor | null
  closeNote: string | null
  mergedInto: number | null
}

/** A recorded change of one item (GET /api/inbox/changes). */
export interface InboxChange {
  id: number
  at: number
  item: number
  actor: InboxActor
  op: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  note: string | null
}

export interface InboxPlanBlock {
  kind: 'event' | 'item'
  /** ms epoch */
  start: number
  end: number
  title: string
  id?: number
}

/** Today's open `today` items laid into the free time between the calendar's events. */
export interface InboxPlan {
  /** YYYY-MM-DD */
  date: string
  from: number
  to: number
  blocks: InboxPlanBlock[]
  /** item ids that fit nowhere today */
  overflow: number[]
  workMinutes: number
  freeMinutes: number
  calendarAt: number | null
}

export interface InboxCalendar {
  date: string
  at: number
  events: { start: number; end: number; title: string }[]
}

/** The steward: the always-on bot `inbox-steward` whose session keeps the ledger. */
export interface InboxSteward {
  state: 'running' | 'starting' | 'stopped' | 'failed'
  host: string | null
  /** the bot's name (Bots) */
  bot?: string
  /** a message waits in its prompt queue, or it is busy */
  working?: boolean
  tmuxSession: string | null
  sessionId: string | null
  model: string | null
  lastDigestAt: number | null
  pending: number
  reply: { text: string; at: number } | null
  error: string | null
}

/** Settings → Inbox: working time, the steward and its pace, Slack and mail. */
export interface InboxSettings {
  workHours: [number, number]
  workDays: number[]
  language?: string
  slackMinutes?: number
  slackRules?: string | null
  /** false: the steward reads no mail */
  comms?: boolean
  scanMinutes: number
  /** the mail rules; null = the default (`defaultScanRules`) */
  scanRules?: string | null
  stewardModel?: string
  digestMinutes?: number
  digestMinutesOff?: number
}

/** GET /api/inbox — served by the inbox host (`inbox.host`), proxied from everywhere else. */
export interface InboxResponse {
  /** false: no inbox host configured or reachable */
  enabled: boolean
  host: string | null
  error?: string
  updatedAt: number | null
  settings?: InboxSettings & { defaultScanRules?: string }
  sources: { github?: InboxSource; productive?: InboxSource; sessions?: InboxSource; slack?: InboxSource }
  steward?: InboxSteward | null
  /** open and proposed items, by horizon then rank */
  items: InboxItem[]
  /** closed, dropped or merged since the start of today, newest first */
  closed: InboxItem[]
  plan: InboxPlan | null
  calendar: InboxCalendar | null
}

/** POST /api/inbox/items and PATCH …/items/:id. */
export interface InboxItemInput {
  title?: string
  why?: string | null
  horizon?: InboxHorizon
  effort?: InboxEffort
  minutes?: number
  due?: string | null
  state?: InboxItemState
  note?: string
}

/** A session's top-level bead (web/lib/beads.mjs): GET …/sessions/:id/beads. */
export interface BeadSummary {
  id: string
  title: string
  status: string
  type: string
  priority: number | null
  labels: string[]
  updatedAt: string | null
  children: { total: number; closed: number; inProgress: number }
}

export interface BeadsResponse {
  host: string
  enabled: boolean
  beads: BeadSummary[]
}

/** One bead issue, as the viewer shows it. */
export interface BeadIssue {
  id: string
  title: string
  status: string
  type: string
  priority: number | null
  labels: string[]
  assignee: string | null
  owner: string | null
  description: string
  design: string
  acceptance: string
  notes: string
  parent: string | null
  blockedBy: string[]
  related: string[]
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
  closeReason: string | null
  commentCount: number
}

/** GET …/sessions/:id/beads/:beadId: the viewer. */
export interface BeadDetail {
  host: string
  issue: BeadIssue
  parent: { id: string; title: string; status: string } | null
  children: BeadIssue[]
  comments: { author: string | null; text: string; createdAt: string | null }[]
}

// ---- architecture maps (plain/internal/core/architecture-maps.plain) ------------------------------

/** What /api/fleet advertises per host: enough to match a PR's repo to an architecture. */
export interface ArchitectureSummary {
  id: string
  name: string
  /** the GitHub `owner/name`s (lower case) of the repos it spans */
  remotes: string[]
  map: boolean
  diff: boolean
}

/** One build of an architecture: its current map, or the diff of a set of PRs. */
export interface ArchitectureBuild {
  host: string
  id: string
  name: string
  kind: 'map' | 'diff'
  key: string
  prs: string[]
  rev: string | null
  state: 'none' | 'queued' | 'building' | 'ready' | 'error'
  queuedAt: number | null
  startedAt: number | null
  builtAt: number | null
  durationMs: number | null
  builtRev: string | null
  error: string | null
  /** the command's output, its last 8 KB */
  log: string
  stats: { boxes: number; relations: number; changes?: number; counts?: { added: number; changed: number; removed: number } | null; notice?: string | null } | null
  hasModel: boolean
}

/** One Settings → Architectures entry (config `architectures`). */
export interface ArchitectureEntry {
  id: string
  name: string
  repos: { path: string; remote?: string | null }[]
  central: string | null
  map: string | null
  diff: string | null
  timeoutMinutes?: number | null
}

export interface ArchitecturesResponse {
  host: string
  architectures: (Omit<ArchitectureEntry, 'repos'> & {
    repos: { path: string; resolved: string; exists: boolean; remote: string | null; remoteOverride?: string }[]
    lastMap: ArchitectureBuild | null
  })[]
  saved?: boolean
}

/** The fleet-wide roles one host's config names (web/lib/hosts.mjs fleetRoles); unset → null. */
export interface FleetRoles {
  defaultHost: string | null
  grouping: string | null
  inbox: string | null
  slack: string | null
  slackBridges: Record<string, string>
  slackSpawn: string | null
  github: string | null
  githubBridges: Record<string, string>
  productive: string | null
  productiveBridges: Record<string, string>
  veranda: string | null
  focus: string | null
  /** web.operator.hosts in order (first reachable runs it); [] when unset. */
  operator: string[]
}

/** One role a host has (Settings → Hosts). */
export interface HostRole {
  id: string
  label: string
  detail?: string
}

/** How the serving host's config reaches a host (`hosts.<name>`); a token by its source only. */
export interface HostConnection {
  ssh: string | null
  editorSsh: string | null
  web: string | null
  webProxy: string | null
  webConnect: string | null
  fleetBin: string | null
  token: { source: 'file'; file: string } | { source: 'keychain'; service: string } | null
}

export interface HostEntry {
  name: string
  /** The server this page comes from. */
  self: boolean
  /** Listed under `hosts` (false: only `self`). */
  configured: boolean
  shared: boolean
  connection: HostConnection
  roles: HostRole[]
}

/** GET /api/hosts: every configured host as the serving server's config sees it. */
export interface HostsResponse {
  self: string
  roles: FleetRoles
  /** Roles Settings → Hosts may move → the config key it writes. */
  editable: Record<string, string>
  /** Why each other role is read-only there. */
  locked: Record<string, string>
  hosts: HostEntry[]
}

/** GET /api/hosts/:host/info: that host's own answer. */
export interface HostInfo {
  host: string
  version: string
  apiVersion: number
  commit: string | null
  committedAt: string | null
  startedAt: number
  uptime: number
  platform: string
  /** false: config `spawn: false` (no agent sessions there). */
  spawn: boolean
  /** It runs a relay (`web.relay`). */
  relay: boolean
  /** It watches its load (`resources.enabled`). */
  load: boolean
  /** It can restart its own web server. */
  restart: boolean
  /** The roles its own config names. */
  roles: FleetRoles
}

/** POST /api/hosts/:host/roles */
export interface HostRolesBody {
  roles: Partial<Record<string, string | null>>
  /** The Inbox's settings, carried to the new Inbox host. */
  inbox?: Partial<InboxSettings>
  dryRun?: boolean
}
export interface HostRolesResult {
  host: string
  roles: FleetRoles
  written: string[]
  dryRun: boolean
  restart: boolean
}
