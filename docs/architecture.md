# Architecture

`fleet` has one core and several front-ends. The core knows how to find Claude Code sessions (and
Codex and pi ones — [Other harnesses](#other-harnesses)) on a
machine, drive them, manage tmux sessions and reach other machines. The CLI, the TUI dashboard and
the web app are views on top of it.

```
                ┌────────────────────────── crates/fleet ──────────────────────────┐
                │  core (library)                                                  │
                │   discovery ── Claude registry + ps + tmux/iTerm → Session[]     │
                │   backend   ── peek / send / keys / focus / spawn (tmux, iTerm)  │
                │   naming    ── generated titles + cache                          │
                │   tmux      ── tmux-session management (list/new/kill/stale…)    │
                │   config    ── the shared config file                            │
                │   hosts     ── host resolution, ssh dispatch                     │
                ├──────────────────────────────────────────────────────────────────┤
                │  cli (clap + text/JSON rendering)      tui (ratatui dashboard)   │
                └──────────────────────────────────────────────────────────────────┘
                              ▲ `fleet list --json` etc.
                ┌─────────────┴──────────── web/ ──────────────────────────────────┐
                │  server.mjs (Node ≥ 22, zero deps) — HTTP API + static PWA       │
                │  peers with the same server on other hosts                       │
                └──────────────────────────────────────────────────────────────────┘
```

## Components

### Core library (`crates/fleet/src/core`)

Pure logic plus thin process wrappers; no printing. Everything a future front-end needs is here:

- **discovery** — builds the list of live sessions (see [below](#session-discovery)).
- **backend** — per-backend control: read the screen, type text, press keys, focus, spawn.
  - tmux: `capture-pane -p -J`, `send-keys -l -- <text>` in pieces of at most 512 bytes + `Enter` (Claude Code takes a bigger burst as a paste and drops the first ~1 KB of a write longer than that; multi-line text: `load-buffer` + `paste-buffer -p`, since `send-keys -l` drops newlines), `new-session` / `new-window`.
  - iTerm: AppleScript via `osascript`; values are passed as argv, never interpolated into the
    script. Text is written without a newline, then an empty write submits it (a trailing newline
    would be swallowed by bracketed paste).
- **naming** — generates short kebab-case titles by asking `claude -p --model haiku` what a
  session is working on (falls back to git branch / first prompt); cached across runs.
- **tmux** — tmux-*session* management inherited from `ws`: matching, sanitizing, stale detection.
- **config** — reads and patches the shared config file.
- **hosts** — resolves the target host and dispatches over ssh.
- **tools** — binary lookup (`PATH` plus Homebrew fallbacks), `~` expansion.
- **brief** / **stack** — the [session brief](#session-briefs) and [session stack](#session-stacks)
  files: format, merge rules, storage.
- **repos** / **prs** — [`fleet repos`](cli.md#repos) (keep checkouts fresh) and
  [`fleet prs`](cli.md#pull-requests) (the GitHub PRs that need you, through `gh`, joined with
  those checkouts and their worktrees).
- **tasks** — [`fleet tasks`](cli.md#productive-tasks): your open Productive tasks over its REST
  API (`curl`), by column, cached, with each workflow's statuses; moving a task between statuses.
- **snapshot** — [session recovery](#session-recovery): records what runs, marks it dormant after
  a reboot, restores it.

### CLI and TUI

`crates/fleet/src/cli` parses arguments and renders text or JSON; `crates/fleet/src/tui` is the
`watch` dashboard (ratatui). Neither contains discovery or backend logic.

### Host dispatch

Every command has a target host: `-H/--host <name>`, else `FLEET_HOST`, else a default
(`defaultHost` for tmux-session commands, this machine for everything else). `--local` forces the
local machine.

- target == `self` → run locally;
- otherwise → `ssh <hosts.<name>.ssh> fleet <same args>`.

The remote runs `fleet --local <args>` (so it never hops again), found as `hosts.<name>.fleetBin`,
then `~/.local/bin/fleet`, then `PATH` (with `FLEET_CMD`/`FLEET_JOB_RUN`/`FLEET_GH_IDENTITY`/`FLEET_DEBUG`/`FLEET_DRY_RUN` exported, never
`FLEET_CONFIG`) — install it with `fleet install --host <name>`. ssh is
invoked with a connect timeout (`FLEET_CONNECT_TIMEOUT`, default 5 s), keepalives and ControlMaster
multiplexing (off with `FLEET_MUX=0`); a tty (`-t`) is requested when both stdin and stdout are
terminals, otherwise `-T` with `BatchMode`. Directory arguments under `$HOME` are rewritten to `~/…`
so they resolve on the remote. An ssh failure (exit 255) becomes a friendly message and exit code 4.
`FLEET_DRY_RUN=1` prints what would run.

There is no chained hopping: a host dispatches only to hosts in its own config.

### Web server (`web/`)

Every machine runs the same `server.mjs`. It:

- serves the static UI, installable as a PWA: the React app built to `web/ui/dist/`
  (`fleet web build`; until then `/` is a "not built" placeholder);
- exposes **its own** sessions, discovered with `fleet list --json` (cached ~2 s);
- drives its own backends directly for peek/send/keys (it needs untruncated, header-free output);
- reads chat transcripts from `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`;
- for the whole-fleet view, fetches each peer's local list over HTTP and merges.

Requests for another host are proxied once to that peer with `?local=1`, and requests carrying
`?local=1` are never proxied again, so there are no loops. Either machine's URL shows everything.

**Token auth (`web.auth`, off by default).** On a machine other people log in to, the network is
not a boundary: every local user reaches loopback. With `web.auth.keychain` set (the service name of
a macOS Keychain item holding a token of at least 32 characters, e.g. `openssl rand -hex 32`), every
request needs the token, from loopback too: an `Authorization: Bearer <token>` header (peers, curl,
the operator's `./api`, which hands curl the header on stdin so the token never shows in `ps`) or
the `fleet_auth` cookie a browser gets from `/login` (HttpOnly, SameSite=Lax, a year; it holds an
HMAC of the token, so a new token signs every browser out; `POST /logout` clears it).
`web.auth.passwordKeychain` (optional, at least 8 characters) is a second secret `/login` accepts,
one a person can type on a phone; it never works as a Bearer token. After 5 wrong logins in 15
minutes `/login` answers **429** until the oldest ages out. The secrets come from the Keychain
(`security find-generic-password -s <service> -w`) or, on a host without one (Linux), from files:
`web.auth.tokenFile` / `web.auth.passwordFile` (`~` allowed; a file wins over its Keychain item when
both are set; a file its group or others may read or write — `mode & 077` — is refused and logged,
never read: `chmod 600` it). Both are read on demand, trimmed, cached once read and retried every
30 s while missing: until the token is readable (a locked Keychain, no file yet) the server fails
closed with **503**. `/api/health` stays open. A
refused API call is **401** with `x-fleet-auth: login`, which sends the UI to `/login`; a page
navigation is redirected there. Peers reach such a host with `hosts.<name>.webTokenKeychain`, or
`hosts.<name>.webTokenFile` on a server without a Keychain (lib/auth.mjs, lib/peers.mjs). The `ssh` path (the CLI) is unaffected: ssh is its own auth.

Without it the server has no auth; it relies on the network (tailnet) for access control. That only holds
when it listens on the tailnet alone: `web.bind` `0.0.0.0` (the default with a config) also
listens on the LAN and any VM or container bridge. Set `web.bind` to the machine's tailnet IP
and the server listens there **plus loopback** (`127.0.0.1`, or `::1` for an IPv6 bind), so
`scripts/deploy.sh`, the desktop app and the server's own calls keep working; if that address is
not up yet the server exits and launchd starts it again.

Two checks (`web/lib/guard.mjs`) cover what the network does not: a web page open in a browser
on the tailnet.
- **Host**: a request must name the server by an IP address, a loopback name, a fleet host name
  or a `hosts.<name>.web` url's host, this machine's hostname (`name`, `name.local`), a `*.ts.net`
  name or a `web.allowedHosts` entry (`["*"]` turns this check off). Anything else gets **403**,
  which stops DNS rebinding.
- **Origin**: a request with an `Origin` of another host:port gets **403**, unless the origin is a
  loopback name (a UI dev server) or one of the fleet names above (a server behind a reverse proxy
  that rewrites `Host`). Requests with no `Origin` (the CLI, curl, peers proxying, the operator's
  `./api`) pass. This stops cross-site requests (spawn, send, keys) from any page in the browser.

Refusals are logged as `[guard] refused …`. The files
endpoints (chat file links → preview) therefore only serve paths that, after `realpath`, are
inside that host's `$HOME` or the session's cwd, and never secret stores like `~/.ssh` or `.env`.

## Config

One JSON file per machine, owned by the CLI (`fleet init`, `fleet config set`) and read by the web
server. Path: `$FLEET_CONFIG`, else `${XDG_CONFIG_HOME:-~/.config}/fleet/config.json`.

```json
{
  "version": 1,
  "self": "laptop",
  "defaultHost": "workstation",
  "hosts": {
    "laptop":      { "ssh": null,          "web": "http://100.x.y.z:7777" },
    "workstation": { "ssh": "workstation", "web": "http://100.x.y.z:7777" }
  },
  "web":  { "port": 7777, "bind": "0.0.0.0", "dir": null },
  "tmux": null,
  "spawnDirs": [
    { "label": "Project", "paths": { "laptop": "~/Code/project", "workstation": "~/Code/project" } }
  ]
}
```

| key | meaning |
| --- | --- |
| `self` | which `hosts` entry this machine is |
| `defaultHost` | target for tmux-session commands when no `-H` is given |
| `hosts.<name>.ssh` | ssh destination (an `~/.ssh/config` alias or `user@host`); `null` for `self` |
| `hosts.<name>.web` | that host's web server URL; hosts without one are not web peers |
| `hosts.<name>.webProxy` | HTTP proxy the web server reaches that host's `web` url through, for a peer on another network than this machine's tailnet (e.g. a second, userspace `tailscaled` with `--outbound-http-proxy-listen`); needs Node >= 24.5; default direct. The CLI goes over `ssh` and ignores it |
| `hosts.<name>.webConnect` | `host` or `host:port` the web server dials for that host's `web` url instead of the url's own name (directly, or through `webProxy`), while TLS (SNI, the certificate check) and `Host` keep the url's name; for a name the proxy cannot resolve, e.g. a coordination server's extra DNS records behind a userspace `tailscaled`. Default: the url's own address. The CLI goes over `ssh` and ignores it |
| `hosts.<name>.shared` | `true`: a shared shed (other people's sessions run there too), not one of the user's own hosts. The web UI shows it in its own group of the top bar's host rail and leaves it out of the default view ("Mine"), the Inbox and the waiting count; `/api/fleet` stamps each host with `shared` from the serving host's config; `fleet list --mine` / `--shared` split on it. Default `false` |
| `hosts.<name>.editorSsh` | ssh destination the browser's machine uses for that host in "Open in editor" links, when it differs from `ssh` or `ssh` is unset (a web-only peer); default `ssh` |
| `hosts.<name>.webTokenKeychain` | Keychain service of the token that host's `web.auth` asks for; sent as a Bearer header on every request to it (peer fetches, proxying, streams). The CLI goes over `ssh` and ignores it |
| `hosts.<name>.webTokenFile` | the same token in a file (`~` allowed), for a server without a Keychain (Linux): read on demand, trimmed, cached once read (retried every 30 s while missing); refused, and logged, when its group or others may read or write it (`chmod 600`). Wins over `webTokenKeychain` when both are set. The CLI ignores it |
| `web.port` / `web.bind` | web server listen address; with no config at all it binds `127.0.0.1` only. A specific address (a tailnet IP) also listens on loopback; see [Web server](#web-server-web) above |
| `web.auth` | `{ keychain, passwordKeychain?, tokenFile?, passwordFile? }`: Keychain services of the token every request needs (loopback included) and of an optional login password, or owner-only files holding them (a file wins over its Keychain item; `keychain` or `tokenFile` is required) (see [Web server](#web-server-web) above). Unset = no auth |
| `web.allowedHosts` | more names a browser may reach this server by (a reverse proxy's or DNS name not among the hosts' `web` urls), or `["*"]` for any; the Host check above. Default `[]` |
| `web.relay` | `{ listen: "<ip>:<port>", via?: "http://host:port", allow: ["host:port", …] }`: a filtered HTTP `CONNECT` proxy (`web/lib/relay.mjs`) so a peer that cannot reach a host can go through this one. It answers `CONNECT` only, for exact `allow` targets (host case-insensitive, no wildcards): tunnelled through the upstream HTTP proxy `via` (its own `CONNECT`, which must answer 200), or dialled directly without it. A target not allowed → **403**, any other request → **405**, the upstream failing → **502** (**504** on a timeout); refusals are logged as `[relay] …`. Use: a host whose second, userspace `tailscaled` reaches another tailnet (`webProxy` + `webConnect` for those peers) relays for a host that cannot join that tailnet; the latter sets `hosts.<name>.webProxy` to `http://<this host's tailnet IP>:<port>` and the same `webConnect`. **Security:** whoever reaches `listen` can open tunnels to the `allow` targets (and nothing else), with no auth of its own: bind `listen` to a specific tailnet IP (`0.0.0.0` / `::` are refused) and allow the port only from the hosts that need it in the tailnet ACL. Read at start (restart the web server); a `listen` address that is not up yet is retried every 30 s. Unset = no relay |
| `web.dir` | where the web app lives (repo checkout or install dir), detected by `init` |
| `web.node` | `node` binary that runs the web app; `null` → `/opt/homebrew/bin/node`, `/usr/local/bin/node`, then `PATH` |
| `web.code` | on unless `false` / `null`; `{ "cli": "<path>" }` names the VS Code CLI (default: the newest `~/.vscode-server/code-<commit>` Remote-SSH left, the VS Code app's, `code` on PATH). Serves [VS Code in Fleet](#vs-code-in-fleet) at `/code/<host>/` and puts `codeUrl` on briefs |
| `web.editor` | `"vscode"` (default) \| `"cursor"` \| `null`: the scheme of the "Open in editor" link the API puts on briefs and session rows (`editorUrl`, see [Session briefs](#session-briefs)); `null` = no link (the UI hides the button) |
| `web.editorSsh` | ssh destination other machines use for **this** host in those links (e.g. the alias in the laptop's `~/.ssh/config`); default `<user>@<the hostname the browser used>` |
| `web.ui` | static UI directory to serve instead of the bundled one; unset → `web/ui/dist`. The old `"classic"` value (the removed vanilla UI) is ignored |
| `web.quickReplies` | composer chips: strings or `{ label, text }` |
| `web.models` | New session model picker: `[{ id, label }]` or bare ids (`""` = Claude's default, no `--model`); default Default, Fable 5.1, Opus 5.5, Sonnet 5, Haiku 4.5 |
| `web.autoName` | `{ enabled, intervalMinutes }` (default off, 5 — opt in with `enabled: true`): the web server runs `fleet name --all --settled --adopt-tmux` on its host on that schedule (a session gets a title once it has a second prompt or a brief; titles are display-only, see [Session titles](#session-titles)); a web spawn with a first prompt also gets a targeted `fleet name <id>` once it has replied |
| `web.grouping` | `{ enabled, intervalMinutes }` (default off, 10): this host's web server runs `fleet group` over the whole fleet on that schedule and serves `/api/groups` (see [Smart grouping](#smart-grouping)) |
| `web.uploads` | `{ dir, maxMB, retentionDays }` (default `~/.local/share/fleet/uploads`, 100, 14): files dropped / pasted / picked in the web UI are stored there on the session's host as `YYYY-MM-DD/<rand>-<name>`, and their absolute path goes into the prompt; day dirs older than `retentionDays` are removed (`0` keeps them) |
| `web.beads` | `{ enabled, dir }` (default on when `bd` is on PATH; `dir` → bd's `BEADS_DIR`, else `$BEADS_DIR`, else bd's own lookup from the session's cwd): the session's [beads](https://github.com/steveyegge/beads) issues in Details |
| `web.briefs` | `{ enabled, model, idleMs, minIntervalMs, maxDeltaChars, maxCallsPerHour, minNewTurns, minNewChars, maxBriefChars }` (default off, `haiku`, 60 s, 15 min, 12000, 12, 2, 2000, 3000): background generation of [session briefs](#session-briefs) on this host; reading and editing briefs (and a manual regenerate) work either way |
| `web.stacks` | `{ syncMinutes }` (default 2): how often this host's web server runs `fleet stack sync` while any of its sessions is in a [stack](#session-stacks) |
| `web.memos` | `{ dir, audioDir, model, vocabulary }` (default `~/.local/share/fleet/memos`, `~/.local/share/fleet/memo-audio`, `haiku`, `[]`): voice memos (`#/memos`). Each memo is `dir/<date>-<slug>.md` (frontmatter `title`, `created`, `duration`, `recording`, `status`; the transcript as the body), so `dir` can be a folder in a notes repo; segment audio stays in `audioDir`. `model` titles them via `claude -p`; `vocabulary` (names, projects, tools — up to ~1500 chars) steers the spelling of every segment's transcription. Needs the transcription key |
| `web.features` | `{ <feature>: true \| false }` (absent = on): the switches of the optional features (`web/lib/features.mjs`): `inbox`, `operator`, `code`, `dictation`, `memos`, `brain` (`notes`, its old name, is still read), `focus`, `beads`. A feature runs when it is switched on and has what it needs (its key, config or binary); one switched off is normalized as if it were not configured. Settings → Features lists them with what each is for and still needs, marks the experimental ones (Inbox, Voice operator, VS Code in Fleet) Beta, and writes a switch with `fleet config set web.features.<id>`. While a feature is on, its card also sets it up (the brain folder, the focus commands, the inbox host…: `POST /api/features/:id/settings`); switches and settings apply when the server restarts |
| `web.brain` | `{ root, name?, searchCmd?, exclude? }` (default off; `web.notes`, its old name, is read when `web.brain` is absent; without a root in either, `brain_root:` from `~/.brainrc` when that folder exists): your brain, one folder of markdown notes on this host. The web UI's Brain explorer (`#/brain`; `#/notes` still opens it) and the composer's `brain:` autocomplete both read `root`; `name` defaults to `Brain`. The explorer — browse, full-text search (built in, or an external `searchCmd` such as `rg -n -i -F {query}`), preview with `[[wiki]]` / relative links between notes; hidden entries, `node_modules`, `.gitignore`d paths and age-encrypted blocks are never served (web/ARCHITECTURE.md → notes). Peers browse each other's notes through the usual proxy |
| `web.voice` | `{ provider?, language?, keepTakes?, takesDir? }` (default `openai`, none, `0`, `~/.local/share/fleet/voice-takes`): `provider` `elevenlabs` transcribes voice prompts and memos with ElevenLabs Scribe (`scribe_v2`, key `ELEVENLABS_API_KEY` from the env or the Keychain; session and repo words as keyterms), falling back to OpenAI when it fails or has no key; `language` pins Scribe's language (e.g. `hr`: left to itself it takes short Croatian for Czech). With `keepTakes` > 0 every transcribed voice prompt is saved in `takesDir` (`<time>.webm` + `<time>.json` with its text, model, prompt and length), the newest `keepTakes` kept — a corpus to compare transcription models on; the other provider (when its key is there) transcribes each kept take in the background and its text lands in the .json as `alt: { model, text, ms }`. Recordings stay on this server |
| `web.operator` | `{ hosts?, model?, voice?, clearIdleMinutes? }` (default `[self]`, Claude's default model, `alloy`, 60): the [voice operator](#voice-operator) — `hosts`: where it runs, the first that answers (set the same list on every machine so all talk to one operator); the model its Claude session runs; the OpenAI voice that reads its replies; `/clear` after that many idle minutes (0 = never) |
| `web.theme` | `{ palette? }` (default none: the UI's own default, Suite): the colour palette a viewer gets until they pick one in Settings → Theme (a pick is kept per browser). Any palette id (`[a-z][a-z0-9-]*`); the server writes it on the served `index.html` as `<html data-default-palette>`, so the pre-paint script starts in it, and a build without that palette falls back to Suite. Applies when the server restarts |
| `web.focus` | `{ host?, start?, stop?, status?, minutes? }` (default: none, 60 minutes): Focus mode — the sidebar toggle runs your own focus commands (Do Not Disturb, quitting distracting apps…) on `host`, the machine you sit at; set `host` the same on every machine. `start` / `stop` / `status` are shell commands (`sh -c`) read by `host`'s server: `{minutes}` in `start` becomes the session length (`minutes` by default); `status` (optional) says on with exit 0 and off with any other, unless it prints a JSON `{ active, remainingMs?, endsAt? }`; without it the server keeps the state itself (on from a start until its minutes run out or a stop). Unset, or a host without `start` and `stop` (501): no toggle |
| `web.files.roots` | array of dirs (`~` expanded, default `[]`): extra roots a relative file path in chat may be under. A relative path missing under the session cwd first matches files the session touched (from its transcript), then ancestors of those, then these roots; the sandbox stays `$HOME` + cwd |
| `desktop.url` | the server [Fleet.app](desktop.md) opens instead of `hosts.<self>.web`; unset → this machine's server |
| `desktop.fallbacks` | servers [Fleet.app](desktop.md#fallbacks) opens, in order, when that one does not answer: URLs, or `"self"` for this machine's own |
| `tmux` | tmux binary; `null` → `PATH`, then `/opt/homebrew/bin`, `/usr/local/bin` |
| `hosts.<name>.fleetBin` | path to `fleet` on that host; `null` → `~/.local/bin/fleet`, then `PATH` |
| `fleetBin` | this machine's `fleet` binary (used by the web server) |
| `claude` | command that launches Claude Code in spawned sessions (default `claude`) |
| `harnesses` | `{ codex: { command }, pi: { command } }`: how the [other harnesses](#other-harnesses) launch (default the bare name); plus, for `claude` / `codex` / `pi`, `model` and `effort`: the defaults a spawn uses when it picks none ([cli.md](cli.md#harnesses)). Read leniently |
| `spawnDirs` | directories offered for new sessions, per host (`paths.<host>`); also edited from the web UI (Settings → Start directories, which writes it through `fleet config set`). They are also the spawn allow-list. An entry with `"hidden": true` stays on the allow-list (e.g. a dir only an app's [embedded panel](#embed-view) spawns in) but is not offered in the New session menu up front (its **+N hidden** button shows them); when a host has only hidden entries it offers Home, and the hidden dirs stay allowed. `fleet config show --resolved` lists them with `"hidden": true` |
| `architectures` | [architecture maps](#architecture-maps) this host builds: `[{ id, name, repos: [path \| { path, remote }], central?, map?, diff?, timeoutMinutes? }]` — the checkouts it spans (their GitHub remotes match PRs to it), the folder its commands run in, and the commands that write its [model JSON](architecture-model.md) (`{out}`, `{prs}`). Read from the file on every request; edited in Settings → Architectures (`fleet config set architectures`) |
| `resources` | `{ enabled, load: { hot, critical }, memory: { hot, critical }, psi: { hot, critical }, enterSeconds, criticalEnterSeconds, exitSeconds, alerts, maxBusy, relief, reliefBusySeconds, reliefMinMb, processes, reliefBrowserMinutes }` (default off; 3 / 5 × cores (5-minute average), 10 / 5 % memory free (macOS), 10 / 10 % (PSI), 300 / 180 / 300 s, alerts on, cap 10 working sessions (0: none), relief on, busy sessions after 180 s (0: never), only sessions from 300 MB when memory is short (0: any), processes: watchman from 1 GB, orphaned automation browsers after 30 min (0: never)): the web server watches this machine's load and holds new sessions while it is under heavy load — see [Host load](#host-load). Settings → Host load stores only what differs from the defaults. Read at start |
| `usage` | `{ enabled, fallback: { claude, codex, pi }, limits: { session, weekly, paceMargin } }` (default off; `claude→codex`, `codex→claude`, `pi→claude`; 90 / 95 %, 15 points): a spawn whose subscription is at its limit starts on the fallback harness — see [Subscription fallback](#subscription-fallback). Read on every CLI run; the web server applies a Settings save at once |
| `spawn` | `false`: this machine never runs agent sessions — an always-on server that only serves the web app and its single-home services (Slack and GitHub bridges, inbox, grouping). Read by the machine it is set on (its own config; CLI and web server, the server at start). It offers no spawn dirs (`/api/fleet`: `spawn: false`, `spawnDirs` and `hiddenSpawnDirs` both `[]`), every web route that would start an agent on it answers **403** `{ error: "<host> does not run agent sessions (config spawn: false)", noSpawn: true }` (`/spawn` — so the embed view, the Slack and GitHub bridges' spawns on it — `prs/spawn`, the PR notes handoff, `tasks/spawn`, `schedule`, `jobs/:name/run`, `dormant/restore` (a dry run still answers), a stack sibling here, `POST /api/operator`, which then moves on to the next of `web.operator.hosts`); `restore.onBoot` is skipped; the web UI does not offer it in New session or the other spawn entry points; the CLI's `spawn`, `handoff`, `stack spawn` (here; `--on` another host is fine), `pr spawn`, `task spawn`, `schedule add`, `bots run` and `restore <target> \| --all` refuse with that message, locally or via `-H` (the remote CLI reads its own config). tmux-only commands (`new`, `tmux …`) and the bridges themselves keep working. Default (absent, or any other value): `true`, spawning as usual |
| `tui` | dashboard preferences: `rows` (`"1"`, `"2"`, `"auto"`), `mouse` |
| `naming` | generated names: `enabled`, `model` (default `haiku`), `syncTmux` (tmux name follows the title, default on), `autoTitle` |
| `stacks` | [session stacks](#session-stacks): `enabled` (default `true` — `false` = never call the model; a new stack gets the skeleton StackBrief), `model` (default `sonnet`) |
| `restore` | [session recovery](#session-recovery): `onBoot` (default `false`) — when `true`, this host's web server runs `fleet --local restore --all` once at start if there are dormant sessions, at most once per boot (it remembers the boot id in `${XDG_STATE_HOME:-~/.local/state}/fleet/web-restored-boot`); the result is logged. For an always-on machine. Recently closed sessions are never part of it. `keepClosedDays` (default `7`, a number ≥ 0; `0` turns the [recently closed](#recently-closed) list off) — how long a session closed within a boot stays restorable; at most the newest 50 are kept |
| `bots` | [`fleet bots`](cli.md#bots), per machine: `{ "<name>": { schedule \| on, dir, prompt \| promptFile, command, harness, model, ghIdentity, enabled, keep, sessionName } }` — agent sessions this host starts from a recipe; `on: { github: { repo, branch, every, backfill } }` starts one per new branch instead of on a schedule ([GitHub triggers](cli.md#github-triggers)); `on: { slack: { channel, mode, task } }` keeps one session live, connected to a Slack channel ([Resident bots](cli.md#resident-bots-slack)). Read leniently: a bad bot is a warning and is skipped |
| `ghIdentities` | [GitHub identities](cli.md#github-identities), per machine: `{ "<name>": { command, login, prompt } }` — GitHub Apps a spawned session can act as. Read leniently: an entry without `command` (or with a bad name) is skipped |
| `jobs` | the old name of `bots`, still read; a name in both is the `bots` one |
| `repos` | [`fleet repos`](cli.md#repos), per machine: `roots` (default `["~/Code"]`; every directory directly under a root with a `.git` is a repo; a root with its own `.git` is that one repo), `every` (default `"24h"`; `30m` / `12h` / `7d`), `overrides` (`{ "<dir name or ~/path>": "30m" }`), `exclude` (dir names or `~/` paths). Read leniently: a bad value is a warning and falls back to its default |
| `prs` | [`fleet prs`](cli.md#pull-requests), per machine: `orgs` (search only these orgs), `repos` (`owner/name`s; with `orgs`, any of them), `refresh` (default `"5m"`, at least `1m`: how old the cache may get), `worktrees` (default `"~/Code/worktrees"`: where `fleet pr checkout` puts new worktrees). None of `orgs`/`repos` = all of GitHub. Read leniently |
| `tasks` | [`fleet tasks`](cli.md#productive-tasks), per machine: `organization` (an id; may be left out when the token belongs to one organization), `projects` (ids: only tasks in these), `refresh` (default `"5m"`, at least `1m`), `token` (the Productive API token; `$FLEET_PRODUCTIVE_TOKEN` wins over it), `keychain` (else: the service name of a macOS keychain item holding it, read with `security find-generic-password -s <service> -w` — keeps the token out of the file; `$PRODUCTIVE_API_TOKEN` is the last fallback). Read leniently |
| `gh` | `gh` binary for `fleet prs`; `null` → `PATH`, then `/opt/homebrew/bin`, `/usr/local/bin` |
| `grouping` | smart grouping: `enabled` (default `true` — `false` = repository fallback only), `model` (default `haiku`), `host` (the one host whose web server runs it; peers proxy `/api/groups` there), `consolidateMinutes` (default 60) |
| `inbox` | the [inbox](#inbox): `host` (the one host whose web server runs it; peers proxy `/api/inbox` there — unset = no inbox), `scanMinutes` (60), `workHours` (`[8, 18]`), `workDays` (`[0,1,2,3,4,5,6]`, 0 = Sunday; the three are also set from Settings → Inbox), `model` (`haiku`, the Slack + mail scan), `briefModel` (`haiku`), `briefMinutes` (45), `language` (`"English"`, the brief's), `comms` (`true`; `false` = no Slack + mail scan), `slackMinutes` (2), `slackModel` (`haiku`), `slackRules` (`null`; extra rules for the Slack sort), `scanRules` (`null` = the built-in rules; text = the scan's own rules: what counts and how an answered thread is told apart, inside a fixed frame). All but `host` are set from Settings → Inbox. It runs only when `host` has a token for at least one source — the Slack user token (`FLEET_INBOX_SLACK_TOKEN`), a Productive API token (`tasks.token`, `tasks.keychain`, `$FLEET_PRODUCTIVE_TOKEN` / `$PRODUCTIVE_API_TOKEN`) or a GitHub login (`gh auth token`, `$GH_TOKEN`) — checked when the server starts; without one Settings → Features says so and `/api/inbox` answers `enabled: false` with the reason. `FLEET_WEB_INBOX=0` turns it off on a server |
| `slack` | [Slack connections](#slack-connections): `host` (the host whose web server runs the bridge; peers proxy `/api/slack` there — unset = off), `owner` (your Slack user id `U…`: your messages in a connected thread are marked as the owner's), `owners` (a list of such ids, for a machine several people own, e.g. a shared shed: each is marked as an owner, may start sessions with a mention when `spawn.from` is unset, and `owner` is added first), `bridges` (`{ "<host>": "<bridge host>" }`: that host's sessions are connected by another bridge, one with its own Slack app; set it on every server you connect from), `spawn` (read by the bridge's server: a mention of its app [opens a session](#slack-connections) — `{ host (default: this one), dir (a spawn dir there; `~/…` = that host's home; none = its first), model, harness, ghIdentity, minutes (`1d`), mode, task, from }`, `from`: `"anyone"` in a channel the app is in, or a list of user ids; default the owners only). `FLEET_WEB_SLACK=0` turns it off on a server |
| `connections` | [Connections](#connections-sleep-and-wake), what every connection does unless it sets its own: `keep` (minutes a connected session may idle before it is put to sleep, 10–43200, or `0` / `"never"`; default `60`). Read live (the settings reloader, every 5 s); `PUT /api/connections/settings` writes it on every bridge server |
| `veranda` | [Veranda connections](#veranda-connections), **opt-in** — without it nothing runs, polls or shows: `host` (the host whose web server runs the bridge; peers proxy `/api/veranda` there), `socket` (Veranda's bot API unix socket on that host, absolute or `~/…`; required there), `url` (where guests open Veranda, printed with the passphrase), `defaultMinutes` (120; 1–43200), `notices` (`{ waiting, ended }`: the texts Fleet posts in the room; default short English — set them for Veranda's language). `FLEET_WEB_VERANDA=0` turns it off on a server |
| `github` | [GitHub connections](#github-connections): `host` (the host whose web server runs the bridge, as its `gh` account — unset = off; peers proxy `/api/github` there), `bridges` (`{ "<session host>": "<bridge host>" }`: a host with its own account runs its own bridge for its sessions, like `slack.bridges`), `spawn` (`{ dir, model, harness, keep (unset: `connections.keep`; a duration, or `never`), task, from, repos }`: a review requested from the account by a login in `from` — or `"anyone"` — or on a PR in a repository in `repos` (`owner/name` or `owner/*`, whoever asked; case-insensitive) on a PR no session follows opens a connected session; both empty = nobody; none = off; read live); for an app as the account: `login`, `gh` (the command the bridge runs instead of gh), `cli` (the one sessions post with), `notifications: false`. `FLEET_WEB_GITHUB=0` turns it off on a server |
| `productive` | [Productive connections](#productive-connections): `host` (the host whose web server runs the bridge — unset = off; peers proxy `/api/productive` there), `bridges` (like `github.bridges`), `org` (the organization id; required there), `keychain` (the Keychain service of the account's API token, default `PRODUCTIVE_AUTH_TOKEN`) or `tokenFile` (0600), `spawn` (`{ dir, model, harness, keep (unset: `connections.keep`; a duration, or `never`), task, from }`: a mention of the account by a person in `from` — Productive person ids or emails, or `"anyone"` — on a task no session follows opens a connected session; none = off; read live), `person` (true: the account is a person who also works on the tasks). `FLEET_WEB_PRODUCTIVE=0` turns it off on a server |

Rules: `~` is expanded at use time; unknown keys are preserved when the CLI rewrites the file
(writes go through the raw JSON, never the typed view); a missing file is fine — this machine is
the single host `local`, and remote features say "run `fleet init`"; a present but invalid file is
an error.

Env overrides for the web server: `FLEET_WEB_PORT` (or `PORT`), `FLEET_WEB_BIND`, `FLEET_WEB_UI`,
`FLEET_WEB_AUTONAME`, `FLEET_WEB_GROUPING`, `FLEET_WEB_BRIEFS`, `FLEET_BRIEFS_DIR`, `FLEET_STACKS_DIR`, `FLEET_BIN`, `FLEET_TMUX` — see [web/README.md](../web/README.md).

## Session discovery

Claude Code keeps a live registry: one `~/.claude/sessions/<pid>.json` per running interactive
session with its session id, cwd, name, status (`busy` / `idle` / `waiting`) and what it waits for.
That is the source of truth; `fleet` enriches each entry:

1. **pid → tty** via `ps`.
2. **tty → terminal**: match against `tmux list-panes -a` (pane id, window name, tmux session) and,
   on macOS, iTerm's sessions (session id, tab title). The match decides the **backend**
   (`tmux` / `iterm` / `unknown`) and the **handle** used to control it (tmux pane id like `%87`,
   or the iTerm session id).
3. **titles** from the naming cache (never generated by `list` itself).
4. **subagents and background shells** (`core::background`). The registry says `busy` while *any*
   agent of the session generates, background subagents included, and `shell` while only
   background shells run — though the main prompt is free and takes input at once. So for a
   `busy` / `shell` entry fleet reads the main transcript: a turn ends with `system` /
   `turn_duration`; an `Agent` result with `toolUseResult.status: "async_launched"` starts a
   background agent, a Bash result with `backgroundTaskId` a background shell, and a
   `<task-notification>` (in a user entry or a queue operation) ends either (`SendMessage` starts a
   finished agent again; `TaskStop` / `KillShell` stop one; what started before the process did is
   not running). Only the transcript's tail is read, so a background agent launched before it is
   taken from `subagents/agent-<id>.meta.json`: `requestShape: "background"`, no
   `finished: true`, its transcript created since the process started. A finished background
   agent whose own shells still run (Claude: "waiting on its own background work", resumed when
   one reports) is listed in `background.waiting` with `shells`, from its transcript (shells
   started minus those notified or stopped); that scan is kept in
   `$XDG_STATE_HOME/fleet/agent-shells/` and resumed, since agent transcripts get large. When the main turn has ended and something runs beside it (or the registry says
   `shell`), the session is reported `idle` — `updated_at` then is when the turn ended — with
   `background`. An `Agent` call not answered yet in a turn in progress is a foreground agent
   (`background: false`). None of this is a stable Claude Code API: what is not recognised leaves
   the registry status as it is.

Headless runs (`claude -p`, SDK and CI entrypoints) register too and are filtered out.

### Other harnesses

Codex and pi sessions (`core::harness`) have no registry. One `ps -axww -o pid,etime,tty,args`
finds their interactive processes with a terminal (`codex`, `codex resume|fork`, `pi` — not
`codex exec|app-server|…`, `pi -p|--mode json|install|…`); one `lsof -d cwd` gives their cwds. A
harness whose state dir (`$CODEX_HOME` or `~/.codex`, `$PI_CODING_AGENT_DIR` or `~/.pi/agent`) does
not exist is skipped. Each process is matched to a transcript:

- **Codex**: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, first line `session_meta` (`id`,
  `cwd`, `timestamp`); only files written to since the oldest process started are read. Names come
  from `~/.codex/session_index.jsonl` (`/rename`, or the title Codex generates) with
  `name_source: "codex"`.
- **pi**: `~/.pi/agent/sessions/--<cwd, / as ->--/*.jsonl`, first line `{ type: "session", id,
  cwd, timestamp }`; `/name` is a `session_info` entry (`name_source: "user"`).

Matching: an id on the command line (`codex resume <id>`, `pi --session <id>`) wins; otherwise,
later-started processes first, the newest transcript in the process's cwd created after it
started (3 s slack), then the newest written to since it started. A Codex session before its first
prompt has no transcript yet: `session_id` is `null` and its title `<cwd>-codex`.

Codex runs a session's shell commands through a shared app-server daemon, so in them `$TMUX_PANE` is the pane that started the daemon (or unset); `$CODEX_THREAD_ID` is the session's `session_id`, and `fleet done` / `fleet slack connect|reply` find their own session by it (`core::done::own_pane`).

Status from the transcript tail (512 KiB): Codex is `busy` from `task_started` until
`task_complete` / `turn_aborted`, `waiting` on an `*_approval_request` (until anything else
happens). Codex 0.162 records no approval event, so a `busy` Codex session in a tmux pane also
has its screen read (`capture-pane -p`, at most 500 ms, so a hung tmux cannot stall a poll). An
approval prompt is the bottom-most block of numbered `Yes, …` / `No, …` answers with nothing but
its own wrapped lines, its footer (`Press enter to confirm or esc to cancel`) and blank lines below
it — the composer, a working indicator or any later conversation item below means the dialog was
quoted or already answered — whose head (the lines between the last conversation item and the
answers, joined, so a title wrapped in a narrow pane still counts) holds a title: `Would you like
to run the following command?`, `… make the following edits?`, `… grant these permissions?`, `Do
you want to approve network access to …`, `… needs your approval.`. It makes the session
`waiting`, `waiting_for` `exec approval` / `patch approval` / `permissions approval` / `network
approval` / `terminal input approval` / `mcp approval`; a screen without one leaves it `busy`.
Without a readable screen (iTerm, a pane that does not answer in time), a tool call whose
`sandbox_permissions` argument is `"require_escalated"` and has no output yet counts as `exec
approval` — the field itself, read from the call's JSON arguments or, for the code-mode `exec`
tool, from its JavaScript with string literals treated as data, so a command that only mentions
the words is no request (it is briefly wrong for a command approved earlier for the session,
while it runs); pi is `busy` while the last message is the user's, a tool result, or an assistant turn
that stopped for a tool call. `context` comes from Codex's last `token_count`
(`last_token_usage.input_tokens` of `model_context_window`); pi records no window, so it is `null`.

Targets (`peek <target>`, `send <target>` …) resolve against title, name, session-id prefix or pid,
walking exact → prefix → substring → characters-in-order; two matches on the same rung is an error
listing the candidates, so a loose fragment can never type into the wrong session.

## Session titles

One title per session, one source of truth (`core::title`):

- **The Claude session name is the truth.** `/rename` sets it and Claude persists it in its
  session registry (`name`, `name_source: "user"`).
- **`display_title`** is derived once, in core, and shipped in `list --json`: the Claude name when
  someone chose it (`name_source` ≠ `derived`), else the generated title (`gen_title`), else a
  slug of the first prompt, else Claude's derived `<cwd>-9d` name, else the short session id / pid.
  The CLI, TUI and web UIs draw only this; the tmux name is at most metadata (details panel, the
  TUI's terminal column).
- **The tmux session name is derived**: a slug of the title (lowercase kebab, common Latin
  accents folded, ≤ 48 chars), `-2`, `-3`… on a collision; a name already derived from the title
  (with or without its suffix) is left as is. It is synced on **every** rename — `fleet rename`,
  `fleet name --apply` (auto-naming), the TUI rename buffer, the web UI — but only when the tmux
  session is that Claude session's own: one window, one pane. Shared sessions, `fleet` and the
  dashboard's own session are left alone, with a note saying so. `naming.syncTmux = false` or
  `--no-tmux-sync` opts out.
- **Reverse edge**: `fleet tmux rename` of a single-Claude tmux session renames the Claude session
  (and so the title); raw `tmux rename-session` is not watched and is overwritten the next time the
  title changes. Auto-naming never clobbers a hand-picked tmux name: a derived-name session alone in
  a non-generic tmux session (not `fw-hhmmss`, digits or `<cwd>-xx`) adopts that name as its title.
- **Generated titles are display-only.** No automatic path sends `/rename` with a generated
  title: it lives in the name cache (`~/.claude/fleet-names.json`, `gen_title`), so a Claude name
  that is not `derived` is always a human's choice, and a generated title can keep following the
  work. It is made in two steps. A provisional one from the opening prompts (`fleet name`: the
  web's periodic pass and spawn pass, the TUI). Then, once the session has a brief, every brief call
  also answers a `## Title`, fed the current one and told to keep it unless the focus of the work
  changed; it is stored with source `brief` and `fleet name` serves it as is (no model call) until
  `--refresh`. No extra model call is spent on it: it rides on the brief's gates (idle, new turns,
  interval). The cache merges on write (newer `generated_at` wins) and drops entries older than
  30 days; a live session's brief re-stamps its entry on every update.
- **iTerm** tab titles are not touched: Claude already puts its session name in the terminal title,
  and a tab title set by hand is the user's.
- **When `/rename` may be typed**: `/rename <title>` + Enter goes into the live Claude TUI. A
  session **waiting** on a permission prompt or question is held (the keys would answer it; `--force`
  overrides). A **busy** session is renamed: Claude Code runs `/rename` as a local command the moment
  it is submitted, mid-turn, and the turn carries on untouched (verified live; an older Claude that
  queues input would run it after the turn). Codex and pi get their own command (`/rename`,
  `/name`), and a **busy** one is held (`held: "busy"`): they would queue the text as a message.
  Nothing is queued by fleet — a held rename is refused
  with a message and retried by the caller. Known gap: text half-typed into the session's prompt
  box would be prefixed to `/rename`.

## JSON contracts

These are stable APIs — the web app, scripts and future UIs depend on them. Add fields freely;
never rename, remove or change the type of an existing one without a version bump.

### `fleet list --json`

An array of sessions; every row carries `host` (the name the *caller's* config knows that machine
by — with no config, `local`):

| field | type | notes |
| --- | --- | --- |
| `pid` | number | agent process id |
| `session_id` | string \| null | Claude session UUID |
| `name` | string \| null | Claude session name |
| `name_source` | string \| null | `"derived"` = Claude's cwd+hash fallback |
| `cwd` | string \| null | working directory |
| `status` | string | `busy` \| `idle` \| `waiting` \| `unknown` — `idle` = the main prompt is free, subagents may still run (`background`) |
| `waiting_for` | string \| null | what a `waiting` session is blocked on |
| `updated_at` | number \| null | last status change, ms since epoch |
| `background` | object \| null | what runs beside the main thread: `{ agents: [{ id, description, type, model, background, started_at, last_activity_at, activity }], shells }` (`background: false` = a foreground agent; `activity` = its last tool call, like `Bash: run the tests`); `null` = none or unknown |
| `prompted_at` | number \| null | last human prompt (transcript `origin.kind: "human"`), ms since epoch; `null` when unknown (none yet, Codex / pi). The web list sorts by it |
| `tty` | string \| null | |
| `backend` | string | `tmux` \| `iterm` \| `unknown` |
| `handle` | string \| null | tmux pane id or iTerm session id |
| `tab` | string \| null | tmux window name / iTerm tab title |
| `tmux_session` | string \| null | tmux session the pane lives in |
| `title` | string \| null | first prompt (can be long) |
| `gen_title` | string \| null | generated title, if cached |
| `display_title` | string | **the** title every view draws — see [Session titles](#session-titles) |
| `context` | object \| null | context-window usage (below); `null` when no transcript usage is found |
| `stack` | object \| null | `{ id, label }` of the [session stack](#session-stacks) the session is a member of; `null` when none (read-only stamp: `list` never syncs or writes stack files) |
| `harness` | string | `claude` \| `codex` \| `pi` — see [Other harnesses](#other-harnesses) |
| `model` | string \| null | the model it runs, when known (Claude: the context entry's) |
| `transcript` | string \| null | absolute transcript path (Codex / pi only) |
| `origin` | object \| null | `{ job, run }` of the [job](cli.md#bots) run that started the session (its tmux pane option `@fleet_job_run`); `null` when none |
| `embed` | string \| null | the app whose [embedded panel](#embed-view) started the session (its tmux pane option `@fleet_embed`); `null` when none |
| `git` | object \| null | the git checkout its cwd is in, read from the `.git` files: `{ branch, root, linked, repo }` — `branch` (`null` = detached), `root` (absolute), `linked` (`true` = a linked worktree, `false` = the main checkout), `repo` (GitHub `owner/name` of `origin`, `null` when none). `null` outside a checkout. The web UI links a session to a pull request by `repo` + `branch` (a linked worktree only), on any host |
| `host` | string | which machine the row came from |

`list --all-hosts --json` is the same array across every configured host.

#### Context usage

`context` is `{ used, window, pct, model }`, computed in `core::context` from the tail of the
session's transcript (`~/.claude/projects/<cwd with / and . as ->/<session_id>.jsonl`, falling
back to a scan of the project dirs when the session's cwd changed):

- **`used`** (number): prompt tokens of the **last main-thread assistant entry** with real usage —
  `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. Sidechain (subagent)
  entries, API-error entries, `<synthetic>` and all-zero usage are skipped. Output tokens are not
  counted (the same sum Claude Code's statusline context percentage uses); the reply is counted as
  input on the next turn.
- **`window`** (number): `200000` or `1000000`, inferred — transcripts don't record it. 1M when the
  model id ends in `[1m]`, when the model is natively 1M in Claude Code without a suffix (every
  Fable and Mythos, Opus / Sonnet 5.5 and later), when `used` already exceeds 200k, when `settings.json` pins a `[1m]`
  model of that family, when Claude Code's `~/.claude.json` has recorded that exact model id as
  `<id>[1m]`, or when another live session on the same model id is past 200k without a suffix
  (the model is natively 1M). Otherwise 200k — so a 1M session under 200k with none of these
  signals over-reports its percentage.
- **`pct`** (number): `round(used / window * 100)`; can exceed 100.
- **`model`** (string \| null): `message.model` of that entry.

### Subscription usage

`fleet usage --json` (and the web's `GET /api/hosts/:host/usage`, which adds `host`) reports the
Claude subscription limits of the account logged in to Claude Code on that machine, and under
`openai` the ChatGPT plan Codex is logged in with, from `core::usage`:

```json
{
  "provider": "claude",
  "account": { "uuid": "…", "email": "…", "organization": "…", "plan": "max", "tier": "default_claude_max_5x", "plan_label": "Max 5x" },
  "limits": [
    { "kind": "session", "group": "session", "label": "Current session", "model": null, "percent": 18.0, "severity": "normal", "resets_at": "2026-09-29T22:20:00+00:00", "active": false },
    { "kind": "weekly_all", "group": "weekly", "label": "Weekly · all models", "model": null, "percent": 38.0, "severity": "normal", "resets_at": "…", "active": true },
    { "kind": "weekly_scoped", "group": "weekly", "label": "Weekly · Fable", "model": "Fable", "percent": 37.0, "severity": "normal", "resets_at": "…", "active": false }
  ],
  "extra_usage": { "enabled": false, "used": 0.0, "limit": null, "currency": "USD", "percent": 0.0 },
  "fetched_at": "2026-09-29T20:00:00+00:00",
  "stale": false,
  "error": null,
  "openai": {
    "provider": "openai",
    "account": { "uuid": "…", "email": "…", "organization": null, "plan": "plus", "tier": null, "plan_label": "ChatGPT Plus" },
    "limits": [
      { "kind": "session", "group": "session", "label": "Current session", "model": null, "percent": 3.0, "severity": "normal", "resets_at": "…", "active": false },
      { "kind": "weekly_all", "group": "weekly", "label": "Weekly", "model": null, "percent": 2.0, "severity": "normal", "resets_at": "…", "active": false }
    ],
    "extra_usage": { "enabled": false, "used": null, "limit": null, "currency": null, "percent": null, "balance": 0.0 },
    "fetched_at": "…", "stale": false, "error": null
  }
}
```

- **`openai`** (since the field was added; absent when `$CODEX_HOME/auth.json` holds no ChatGPT
  login): the same shape, from the endpoint Codex's `/status` calls (`GET
  https://chatgpt.com/backend-api/wham/usage`) with Codex's access token and `ChatGPT-Account-Id`.
  Its `primary_window` / `secondary_window` become the session and weekly limits; a
  `code_review_rate_limit` or `additional_rate_limits` add scoped ones (`Weekly · Code review`);
  `credits` becomes `extra_usage` with `balance`. Codex and pi share the plan; pi's own login is
  another OAuth app the endpoint refuses, so only Codex's is read. Cached in
  `$CODEX_HOME/fleet-usage.json` like the Claude read. When one provider fails with nothing
  cached and the other has a read, the command still succeeds: the failed one comes back with
  empty `limits` and `error` (the Claude one at the top level, with `account: null`).
- **Source**: the plan-usage endpoint Claude Code's `/usage` calls (`GET
  https://api.anthropic.com/api/oauth/usage`), authenticated with Claude Code's OAuth access
  token — the macOS keychain item `Claude Code-credentials`, else `~/.claude/.credentials.json`.
  The endpoint is undocumented: its generic `limits` list is used when present, the named windows
  (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`) otherwise. `curl` makes the
  request, with the token on stdin (never in argv). The token is never refreshed (that would
  rewrite Claude Code's credentials): an expired one is an error until Claude Code runs again.
- **`account`**: from `~/.claude.json` (`oauthAccount`) and the credentials' `subscriptionType` /
  `rateLimitTier`; `null` when unknown. The web groups hosts by `account.uuid`, so machines on one
  subscription share one card.
- **`limits[].active`**: the limit currently binding. `severity` is the endpoint's (open set:
  `normal`, `warning`, …); `percent` may exceed 100.
- **Caching**: `~/.claude/fleet-usage.json` holds the last good read and the last failure. A read
  younger than 60s is served from it; after a failure the last good read comes back with
  `stale: true` and `error`, and the endpoint isn't asked again for 2 minutes. With no good read
  at all, the command fails (exit 1) with the reason.

Only the tail is read (256 KiB, widened to 2 MiB then 8 MiB if no usable entry is in it), and the
result is cached in-process per `(path, size, mtime)`, so the `watch` dashboard re-reads a
transcript only after it has grown. Views colour `pct` in the same bands: under 60 dim, 60–85
amber, over 85 red.

### `fleet group --json`

See [cli.md](cli.md#grouping) for the shape. State file: `groups.json` (below).

### `fleet tmux list --json` / `fleet tmux stale --json`

See [cli.md](cli.md#tmux-sessions) for the shapes. `tmux list --json` lists live sessions only;
dormant ones are in `fleet restore --json`.

### `fleet prs --json`

See [cli.md](cli.md#pull-requests) for the shape. Column ids and `Pr` fields follow the add-only
rule; `local` and `rotting` are worked out on every call and never cached, and so is the **unseenMentions** column:
the cache keeps each PR's own column and its `mention`, and every read moves the PRs whose mention
is neither answered nor marked seen (`prs-seen.json`) there.

### `fleet tasks --json`

See [cli.md](cli.md#productive-tasks) for the shape. Column ids, `Task` and `Status` fields follow
the add-only rule; `column` is worked out on every call (the due-soon window moves with the date),
never cached. Each PR's `tasks` (in `fleet prs --json`) holds the task ids its title or description
links to — the join between the two lists.

### `fleet restore --json`

`{ host, bootId, dormant: [DormantView…] }`, and the restore / forget results — see
[cli.md](cli.md#session-recovery) for the shapes and [Session recovery](#session-recovery) for the
state file behind them.

### Web API

JSON over HTTP, errors as `{ "error": "..." }`. At a high level:

| method | path | purpose |
| --- | --- | --- |
| GET / PUT | `/api/hosts/:host/load` | Settings → Host load: `{ host, enabled, settings, defaults, load, restart }`; PUT a `resources` patch (`enabled`, `load.{hot,critical}`, `psi.{hot,critical}`, `enterSeconds`, `exitSeconds`; 400 on junk) → written with `fleet config set resources`, applied live |
| POST | `/api/hosts/:host/load/sample` · `/override` `{ minutes }` (0–1440, 0 ends it) · `/restart` | sample now · let new sessions start whatever the load · restart that web server (501 unless launchd / systemd runs it) — each answers the view (restart: `{ restarting: true }`) |
| GET | `/api/hosts/:host/load/processes` | `{ host, sessions: [{ id, name, status, pid, processes, rssMb, cpu }], others: [{ pid, name, rssMb, cpu }], totalMb, sessionsMb }` |
| GET | `/api/load` | `{ host, enabled, load }`: this host's load verdict (`load: { state, since, reasons, level, sample, updatedAt }`, null while `resources` is off) — see [Host load](#host-load) |
| GET | `/api/hosts/:host/usage/check?harness=&model=&ctx=` | where a new session would start now (`fleet usage check --json`, see [Subscription fallback](#subscription-fallback)): `{ host, enabled, primary, harness, model, fellBack, note, hold, primaryState, fallback, overrideUntil? }`; `ctx` `manual` (default) / `auto` / `bot` |
| GET / PUT | `/api/hosts/:host/usage/settings` | Settings → Usage limits: `{ host, settings, defaults, overrideUntil, checks: { claude, codex }, spawn }`; PUT a `usage` patch (`enabled`, `fallback.<harness>` = another harness or `null`, `limits.{session,weekly,paceMargin}`; 400 on junk) → written with `fleet config set usage`, applied live |
| POST | `/api/hosts/:host/usage/override` | `{ minutes }` (0–1440; 0 ends it): the check is off until then (`fleet usage override`) → the settings view |
| GET | `/api/health` | name, version, apiVersion, self, uptime, autoName (`lastRun`) |
| GET | `/api/settings` | apiVersion, self, host names, quick replies, `transcribe: { enabled }` (this server has a transcription key), `speak: { enabled, voice }` (it can read replies aloud), `operator: { enabled, hosts }` (the [voice operator](#voice-operator) and where it runs), `focus: { host }` (`web.focus.host`, null when unset), `theme: { palette }` (`web.theme.palette`, null when unset), `features` (as `GET /api/features`) |
| GET | `/api/features` | this server's optional features: `{ host, restart, features: [{ id, label, summary, requires, beta, enabled, ready, active, missing, settings }] }` — `enabled` the switch (`web.features.<id>`), `ready` nothing `missing`, `active` both; `settings`: what Settings can set for it, `[{ key, label, kind: host\|text\|path\|command\|number, placeholder?, hint?, value }]` (`value`: what the config file has, null when unset; `web.brain.*` shows `web.notes.*` while only that is set) — inbox `inbox.host`; VS Code `web.code.cli`; memos `web.memos.dir`; brain `web.brain.root`, `web.brain.name`; focus `web.focus.host`, `.start`, `.stop`, `.status`, `.minutes`; `restart` = the server can restart itself |
| POST | `/api/features/:id/settings` | `{ values: { <key>: value \| null } }` (that feature's `settings` keys only; text trimmed, `''` or null clears a key, numbers whole): the whole config is checked with the change, a `host` must be a configured host, then each key is written with `fleet config set` (the first brain save moves `web.notes` to `web.brain`) → `{ host, id, settings, restart }`; applies when the server restarts. 400 on a bad value, 404 unknown feature |
| POST | `/api/features/:id` | `{ enabled }`: write the switch with `fleet config set web.features.<id>` → `{ host, id, enabled, running, restart }` (`running`: what the server runs until it restarts); 404 unknown feature, 400 non-boolean |
| GET | `/api/fleet[?local=1]` | `{ self, hosts: [{ name, ok, error?, sessions, spawn?, spawnDirs, hiddenSpawnDirs?, home?, notes?, stacks? }], snapshotAt }` — `spawn: false` (present only then): that host runs no agent sessions (config [`spawn`](#config)); its `spawnDirs` and `hiddenSpawnDirs` are then `[]` and the UI offers no spawn there — `spawnDirs` (`[{ label, path }]`): what that host offers in New session, without its hidden entries (Home when it offers none); `hiddenSpawnDirs` (same shape, present only when it has any; older servers omit it): its `hidden: true` entries, allowed for spawns (the embed view checks `dir` against both) but not offered — `home`: that host's home directory (for `~/…` paths, e.g. the [embed view](#embed-view)'s `dir`); older servers omit it — `stacks`: that host's [session stacks](#session-stacks), compact (`{ id, label, host, lead, members: [{ session, host, live }] }`), from which the merged view stamps `stack: { id, label, host, lead }` on the rows of members running on *other* hosts; sessions are `list --json` objects + `host` (a Codex session with no transcript yet gets `session_id: "pid-<pid>"` until it has one) (`title` capped at 300 chars) + `editorUrl` (the "Open in editor" link for its cwd, built by the server that answered — see [Session briefs](#session-briefs)); the merged view is a warm background-refreshed snapshot |
| GET | `/api/hosts/:host/sessions/:id/peek?lines=N` | plain-text screen |
| GET | `/api/hosts/:host/sessions/:id/messages?limit=N` | conversation (no tool calls) from the transcript; an AskUserQuestion call is a message of `kind: "question"` with `id` (the tool use id), `questions` (`[{ question, header, multiSelect, options: [{ label, description }] }]`), `text` (a markdown rendering) and, once it has a result, `answers` (per question, the answer string) or `declined: true`. Claude Code (2.1.310+) writes the call to the transcript only once it is answered, so while the session waits on one the terminal is read instead: the prompt's current tab (or its "Review your answers" screen, a question with `noOther: true`) is appended as a question message with `id: "screen:<hash>"`, one question per tab; a prompt typed while Claude works and still in its queue is a `kind: "user"` message with `queued: true`, always last (prompts it took mid-turn show where it took them) |
| POST | `/api/hosts/:host/sessions/:id/send` | `{ text }` → typed + Enter |
| POST | `/api/hosts/:host/sessions/:id/keys` | `{ key }` (Enter, Escape, …) |
| POST | `/api/hosts/:host/sessions/:id/answer` | `{ toolUseId, answers: [{ options: [index…], text? }] }` (one per question) → types the arrows/Enter/text a human would into the pending AskUserQuestion prompt. 400 bad answer (single-select: one option or text; multi-select: at least one), 404 unknown question, **409** (nothing typed) when it is already answered, the session isn't waiting, or the terminal isn't showing that prompt untouched (first question, cursor on option 1). A `screen:` id answers just that tab, and only while the terminal still shows it |
| POST | `/api/hosts/:host/sessions/:id/rename` | `{ title }` (1–64 chars, one line) → `fleet rename <session_id> <title> --json`; 200 with the report, **409** when held (waiting on a prompt, or a busy Codex / pi session; nothing typed), 400 bad title, 502 CLI failure |
| POST | `/api/hosts/:host/sessions/:id/autoname` | regenerate one session's title → `fleet name <session_id> --refresh` (plus `--apply` only when the session already has a chosen name, which this replaces); 200 `{ ok, host, id, name }` (`name` null: unchanged), **409** when held (waiting on a prompt; nothing typed), 502 CLI failure or the model unavailable (the CLI fell back to the branch/title guess; `error` says why, and a dead login says to run `claude auth login`) |
| POST | `/api/hosts/:host/spawn` | `{ name?, dir?, prompt?, model?, harness?, ghIdentity?, embed?, slack? }` → new tmux session running that [harness](#other-harnesses) (`claude` default, `codex`, `pi`; its launcher is config `claude` / `harnesses.<id>.command`; `-n <name>` for Claude and pi only); `dir` must resolve inside one of the host's `spawnDirs`, hidden ones included (else 400; no `dir` = its first offered one); a prompt too long to type (the launch line over ~900 bytes) is written to `~/.claude/fleet-prompts/` and passed as `"$(cat <file>)"`; a first-run trust prompt is accepted (Claude: Down + Enter; Codex: Enter on "Trust and continue"); when the agent never starts (the pane is still just a shell after ~10s) the tmux session is killed and the answer is 502 with the pane's last lines. `ghIdentity` (Claude only; one of the host's `ghIdentities`, else 400): the session acts on GitHub as that [GitHub identity](cli.md#github-identities) — its launcher comes from `fleet --local gh-identity launcher`, and the pane gets `@fleet_gh_identity`. `prs/spawn`, `tasks/spawn` and the stack spawns take it too. `embed` (`[A-Za-z0-9_-]{1,40}`): the app whose [embedded panel](#embed-view) starts it — the pane gets `@fleet_embed`, `list` reports it as `embed`. `slack` (`{ url, minutes, mode?, task? }`, as `/api/slack/link`; on any host whose server reaches `slack.host`, else 400 before anything opens): the session starts with no prompt, is connected as soon as it registers (≤ ~45 s), and `prompt` (max 4000 chars) ends the connection's intro as the owner's first request — or, with `slack.from` (a Slack user id: whose mention started it, `slack.spawn`), as that person's, a colleague's unless it is the owner; `dir` may start with `~/` (this host's home); the answer carries the Link as `slack`. A connection that fails after the spawn: 502 (400 for one the bridge refuses), the session stays idle, its prompt unsent. On a host with config [`spawn: false`](#config): 403 `{ error, noSpawn: true }`, before anything else (so are every other route that starts an agent there) |
| GET | `/api/hosts/:host/harnesses[?refresh=1]` | `{ host, harnesses: [{ id, label, command, installed, models, efforts, defaultModel, defaultEffort }], ghIdentities: [{ name, login }] }` — `fleet --local harness list --json`, cached 10 min (the defaults always fresh from the config); Claude's `models` are `web.models`. An older CLI answers Claude alone; one without `efforts` gets a fixed list |
| PUT | `/api/hosts/:host/harness-defaults` | `{ harness, model, effort }` → the same, with `host`: the default model / effort a spawn of `harness` uses on that host (`harnesses.<id>.model` / `.effort`, written through `fleet --local config set`, live at once). `null` or `""` clears one. Settings → Models sends it to every host |
| GET | `/api/hosts/:host/usage[?refresh=1]` | that host's Claude subscription limits: `fleet usage --json` + `host` (see [Subscription usage](#subscription-usage)); 502 with the CLI's reason (no login, endpoint down with nothing cached) |
| POST | `/api/hosts/:host/prs/checkout` | `{ pr: "owner/repo#123" }` → `{ host, worktree }`: `fleet pr checkout --json` on that host |
| POST | `/api/hosts/:host/prs/seen` | `{ pr: "owner/repo#123" }` → `{ host, pr, seenAt }`: `fleet pr seen --json` on that host — its @mentions of you so far are seen |
| POST | `/api/hosts/:host/prs/approve` | `{ pr, body? }` → `{ host, pr, cached, column }`: `fleet pr approve --json` on that host (its gh login); `column: null` = no longer listed |
| POST | `/api/hosts/:host/prs/dismiss` | `{ pr, undo? }` → `{ host, pr, dismissed }`: `fleet pr dismiss --json` — off the list in Fleet only, until new commits |
| POST | `/api/hosts/:host/prs/sync` | `{ pr }` → `{ host, pr, cached, column }`: `fleet pr sync --json` — just that PR, re-placed in the cached list |
| POST | `/api/hosts/:host/prs/spawn` | `{ pr, prompt?, name?, model?, harness? }` → `{ host, worktree, spawn }`: the checkout, then a new session whose first prompt is `worktree.contextLine` + `prompt` (no `prompt`: just "Working on PR <url> in worktree <path>. Check it out and wait for further instructions."), started in the deepest of the host's spawn dirs that holds the worktree (where Claude already trusts the folder and its CLAUDE.md imports; a fresh worktree stops at both prompts), else in the worktree (like a stack sibling: the web spawner, not `fleet pr spawn`). Starts an agent |
| GET | `/api/hosts/:host/prs[?refresh=1]` | the GitHub PRs that need you, as `gh` on that host sees them: `fleet prs --json` + `host` (see [cli.md](cli.md#pull-requests)), and `local.editorUrl` ("Open in VS Code / Cursor" for the worktree, like a session's `editorUrl`); 502 with the CLI's reason (no `gh`, not logged in, GitHub down with nothing cached), 501 when that host's CLI predates `fleet prs` |
| GET | `/api/hosts/:host/tasks[?refresh=1]` | your open Productive tasks, as that host's token sees them: `fleet tasks --json` + `host` (see [cli.md](cli.md#productive-tasks)); 502 with the CLI's reason (no token, several organizations and none configured, Productive down with nothing cached), 501 when that host's CLI predates `fleet tasks` |
| POST | `/api/hosts/:host/tasks/status` | `{ task, status }` → `{ host, task }`: `fleet task status --json` on that host — moves the task (for everyone) |
| POST | `/api/hosts/:host/tasks/spawn` | `{ task, dir, prompt?, name?, model?, harness? }` → `{ host, task, spawn }`: a new session in `dir` (validated like `/spawn`) whose first prompt is the task's `contextLine` (`fleet task show --json`) + `prompt`. Starts an agent |
| GET/POST | `/api/hosts/:host/focus` | that host's focus status (`web.focus.status`, or what it started): `{ host, active, remainingMs, endsAt, apps, stale }` (`endsAt` null when on with an unknown end; `apps` / `stale` always `[]` / `false` now, kept for the shape); POST `{ on, minutes? }` runs `web.focus.start` (`{minutes}` filled in) / `web.focus.stop` (a no-op when already so) and answers the new status. 501 when that host has no start/stop commands, 502 with the command's message when it fails |
| GET | `/api/hosts/:host/spawn-dirs` | that host's stored `spawnDirs` (canonical `{ label, paths, hidden? }`, `hidden` only when true, keys it does not know kept), whether each of its own paths is a directory there, what it offers now (`offered`) and its hidden dirs now (`hiddenSpawnDirs: [{ label, path }]`) |
| PUT | `/api/hosts/:host/spawn-dirs` | `{ spawnDirs, dryRun? }` → validated on that host (its own paths must exist; `hidden` must be a boolean, stored only when true; other keys on an entry are kept), written with `fleet --local config set spawnDirs`, used at once (no restart); 400 with per-entry `errors`. As powerful as spawn (it widens the spawn allow-list); no auth, like spawn |
| GET/PUT | `/api/hosts/:host/repos` | Settings → Git repos: that host's `repos` settings, every repo (`fleet --local repos --json --all`) and its sync timer; PUT writes `repos` with `fleet --local config set` |
| GET | `/api/hosts/:host/jobs` | `{ host, jobs }`: that host's [bots](cli.md#bots) (the API keeps their old name, jobs), `fleet --local jobs --json` (each with its latest run and live sessions, see [cli.md](cli.md#bots)); a prompt file also gets `prompt.abs` — `~` expanded on that host — `prompt.root` — its git checkout, else its directory — and editor links built like the notes': `prompt.editorUrl` opens the file (at line 1, so a remote path opens as a file), `prompt.rootEditorUrl` its root; null without an editor or ssh alias); 501 when that host's CLI predates `fleet jobs` |
| GET | `/api/hosts/:host/jobs/:name` | one job with every kept run, newest first, each run's sessions with `parent`: `fleet --local jobs show <name> --json` + `host`; 404 no such job. Names: `[A-Za-z0-9_-]{1,40}` (else 400) |
| POST | `/api/hosts/:host/jobs/:name/run` | `{ force? }` → `{ host, name, output }`: `fleet --local jobs run [--force] <name>`. Starts an agent (spawn's trust level); 409 `{ error, busy: true }` while a session of the job is working, unless `force` |
| POST | `/api/hosts/:host/jobs/:name/enabled` | `{ enabled: boolean }` → `{ host, name, enabled, output, job }`: `fleet --local jobs enable\|disable <name>`, then the job as `show` reports it |
| POST | `/api/hosts/:host/jobs/:name/retention` | `{ keep?, closeDone? }` (each a span like `6h` / `2d`, or `never`) → `{ host, name, output, job }`: `fleet --local jobs set <name> --keep … --close-done …`, then the job as `show` reports it |
| GET | `/api/hosts/:host/schedule` | `{ host, entries }`: `fleet --local schedule --json` — pending and recent scheduled sessions ([CLI](cli.md#scheduled-sessions)) |
| POST | `/api/hosts/:host/schedule` | `{ at \| task (+ time), dir, prompt?, name?, model?, harness?, ghIdentity? }` → `{ host, entry }`: `fleet --local schedule add`. `dir` must be in the host's spawn dirs, like a spawn; starts an agent later |
| POST | `/api/hosts/:host/schedule/:id/cancel` | → `{ host, id, output }`: `fleet --local schedule cancel <id>` |
| POST | `/api/hosts/:host/repos/sync` · `/repos/service` | `{ names? }` → `fleet --local repos sync --json` (409 while one runs); `{ install }` → `fleet --local repos install-service [--uninstall]` |
| POST | `/api/hosts/:host/sessions/:id/snooze` | `{ until }` (epoch ms, in the future; the browser resolves "tomorrow 9:00" in its own time zone) or `{ clear: true }` → `fleet --local snooze <id> (--until <ms> \| --clear) --json` → `{ host, id, name, sessionId, title, cleared, snooze: { at, until } \| null }`; 400 bad `until`, 501 when the host's CLI has no `snooze` ([Snooze](cli.md#snooze)) |
| POST | `/api/hosts/:host/sessions/:id/sleep` | `{ ifIdle?, reason?: paused\|asleep\|relief, note? }` (default `paused`) → `fleet --local sleep <id> --json [--if-idle]` (ends it, keeps it dormant), then closes its iTerm tab if it had one. `ifIdle: true` and something waits on it (busy, background agents/shells, a `CronCreate` / `ScheduleWakeup` of its own): 409 `{ error, held, host, id, name }`, and it keeps running |
| POST | `/api/hosts/:host/sessions/:id/kill` | `{ reason?: closed\|auto, note? }` (default `closed`; recorded with `fleet close-reason` first) → SIGTERM (then SIGKILL) Claude, then kill its tmux session (or just its window when the session has others) / close its iTerm tab |
| GET | `/api/groups` | the Board view's groups: `{ enabled, host, intervalMinutes, running, updatedAt, lastRun, groups: [{ id, label, description, source, members: [{ host, id, dormant? }] }] }` (`dormant: true` only on a member that is dormant on its host; never set from stored groups, so the UI also cross-references `GET …/dormant`); served by the grouping host, proxied by every other server (`enabled: false` when nobody runs it) |
| GET | `/api/inbox` | the [inbox](#inbox): `{ enabled, host, error?, updatedAt, brief: { text, at, model } \| null, settings: { scanMinutes, workHours, workDays, model, briefModel, briefMinutes, comms, language, scanRules, slackMinutes, slackModel, slackRules, defaultScanRules }, usage: { today, week, month: { scan, brief, total: { runs, input, output, cacheRead, cacheWrite, costUsd } }, runs: [{ kind, at, model, ok, costUsd, turns, durationMs, input, output, cacheRead, cacheWrite }] }, sources: { github?, productive?, sessions?, slack?, comms? : { at, ok, error, count, nextAt?, running? } }, items: [{ id, source, kind, section, title, ask, url, href, from, at, firstSeen, effort, meta }] }` — served by `inbox.host`, proxied by every other server (`enabled: false` when none is set, or with `error` when that host has no token for any source) |
| GET | `/api/github` | [GitHub connections](#github-connections): `{ enabled, host, login, since, lastPollAt, lastSweepAt, sweepError, error, spawn, links: [GhLink], ended: [GhLink] }` — GhLink = `{ id, host, session, sessionName, repo, number, url, title, login, task, keep \| null (minutes), createdAt, startedBy: { login, at } \| null, pending, waking, delivered, asleep, heldSince, endedAt, endReason, retired }` (`heldSince`: ms since its resume waits for a host under heavy load, else null) (`endReason`: `merged`, `closed`, `unlinked`; `retired`: a session the bridge started was put to sleep after its PR ended); served by `github.host`, proxied by the others (`enabled: false` when none is set); with `github.bridges`: `links` / `ended` of every bridge, each with its `bridge`, and `bridges: [{ host, enabled, error?, login }]`. Connect and comment go to the bridge of the session's host, disconnect to `body.bridge` (default `github.host`) |
| POST | `/api/github/link` | `{ url, host, session \| pane \| tmuxSession, task?, keep? }` → GhLink (`renewed: true` when that session already followed that PR). 400: not a PR URL, a host that is not a peer, a bad `keep`; 404: no such session or PR; 409: the PR is not open, or another session follows it |
| POST | `/api/github/links/:id/unlink` | end the connection now → GhLink |
| GET | `/api/productive` | [Productive connections](#productive-connections): `{ enabled, host, me: { id, name }, since, lastPollAt, error, spawn, links: [PLink], ended: [PLink] }` — PLink = `{ id, host, session, sessionName, taskId, number, url, title, me, task, keep \| null (minutes), createdAt, startedBy: { id, name, at } \| null, pending, waking, delivered, asleep, heldSince, endedAt, endReason }` (`endReason`: `closed`, `gone`, `unlinked`); served by `productive.host`, proxied by the others (`enabled: false` when none is set); with `productive.bridges` merged like `/api/github` (`bridges: [{ host, enabled, error?, me }]`) |
| POST | `/api/productive/link` | `{ url (a task URL or id), host, session \| pane \| tmuxSession, task?, keep? }` → PLink (`renewed: true` when that session already followed that task). 400: not a task, a host that is not a peer, a bad `keep`; 404: no such session or task; 409: the task is closed, or another session follows it |
| POST | `/api/productive/comment` | `{ host, link? \| session \| pane \| tmuxSession, body }` → `{ ok, link, taskId, url, comment }`: a comment on the connected task as the account (`body`: text with a little Markdown, `@[Person:<id>:<Name>]` mentions). 404: the session follows no task; 409: it follows several (name the connection in `link`) |
| POST | `/api/productive/links/:id/unlink` | end the connection now → PLink |
| GET | `/api/slack` | [Slack connections](#slack-connections): `{ enabled, host, error?, socket: { connected, error }, bot: { userId, team, url }, owner, links: [Link], ended: [Link], bridges? }` (with `slack.bridges`: `links` / `ended` of every bridge, `bridges: [{ host, enabled, error?, socket, bot }]`; `host`, `socket`, `bot` stay `slack.host`'s) — Link = `{ id, host, session, sessionName, channel, threadTs \| null, permalink, task, mode, createdAt, until \| null, minutes \| null, pending, delivered, replies, endedAt, endReason, startedBy, blocked, waking }` (`waking`: `{ since, tries, why }` while its session is gone and being restored (`why`: what holds it, e.g. heavy load), else null; `blocked`: `{ at, what }` while its session waits on the owner and the thread was told, else null; `until: null`: no end, it lasts until disconnected; `minutes`: the duration it was connected for, null = no end; `startedBy`: `{ user, name, owner }` when a mention started its session, else null); `spawn`: this bridge's `slack.spawn` (`{ host, dir, model, harness, ghIdentity, mode, task, minutes, from }`, `host` resolved) when it opens sessions on a mention, else null; `bot.name`: the app's bot user name; with `slack.bridges` each of `bridges` carries its own `spawn`; served by `slack.host`, proxied by the others (`enabled: false` when none is set) | Every kind's Link (Slack, GitHub, Productive, Veranda) also carries `keep` (its own idle limit: minutes, `0` = never, `null` = the default) and `sleepsAfter` (what applies: minutes, `null` = never sleeps); Slack and Veranda add `asleep` (its session is not running; the next message wakes it) and `lastActive`, Veranda `waking`. **Changed:** a GitHub / Productive `keep: null` used to mean never; it now means the default (`connections.keep`), and never is `0`.
| POST | `/api/slack/link` | `{ host, session \| pane \| tmuxSession, url \| user, minutes (1–10080, or like `2h`, `2d`, `1w`, or `forever`: no end), task?, mode?: mention \| proactive, first? }` (`user`, or a `url` that is not `http…`: a person — `@name` / name / `U…` — and the connection is the app's DM with them; the Link then has `dm: { user, name }`) → Link (`renewed: true` when that session already followed that thread). 400: a bad link or duration, a session on another host, a conversation the app cannot see; 404: no such session |
| PUT | `/api/slack/spawn` | `{ bridge? (default `slack.host`), spawn: { host?, dir?, model?, harness?, ghIdentity?, minutes?, mode?, task?, from? } \| null }` → that bridge's `/api/slack` status: changes only the fields given of its `slack.spawn` (the rest keep their current values; a field given as `null` goes back to its default: `minutes` 1d, `from` the owner only, the others unset), saves it (`fleet config set`) and applies it at once, no restart; `spawn: null` turns it off (Settings → Slack). Served by the bridge, proxied there once. 400: a bad duration / mode / `from`, a `host` that is neither the bridge nor a peer; 404: an unknown bridge |
| POST | `/api/slack/links/:id/unlink` | end the connection now → Link |
| POST | `/api/slack/links/:id/relink` | `{ minutes? }` → Link: connect that connection's session to the same thread / conversation / DM again, with the same instructions and mode (an ended connection, from `ended`; an active one is renewed). No `minutes` = the duration it had. 404: no such connection or the session is gone |
| POST | `/api/slack/links/:id/keep`, `/api/github/links/:id/keep`, `/api/productive/links/:id/keep` | `{ keep, bridge? }` → that kind's Link: how long its session may idle before it sleeps — a duration (`30m`, `2h`, `1d`; 10m–30d), `never`, or `null` / `default` (`connections.keep`). On the bridge that has it (GitHub / Productive: `bridge`, default `host`). 404 no such active connection, 400 a bad keep |
| POST | `/api/veranda/keep` | `{ id \| room, keep }` → VerandaLink, as above. 403 from a connected session |
| GET | `/api/connections/settings` | `{ host, keep, defaultKeep, bridges }`: `connections.keep` here (minutes, 0 = never), its default, and the servers that run a bridge |
| PUT | `/api/connections/settings` | `{ keep }` (minutes, a duration, `never`, or `null` = the default) → as GET, plus `failed: [{ host, error }]` for a bridge server it could not reach: `fleet config set connections.keep` here and (`?local=1`) on every other bridge server, live at once |
| POST | `/api/slack/reply` | `{ link, text, thread?, pane? \| session? }` → `{ ok, link, channel, ts, threadTs, permalink }`: post in the connected thread (`ts`: the new message's own; `permalink`: null when Slack would not give one). 403: `pane`/`session` is not the connected session; 410: the connection has ended |
| POST | `/api/slack/react` | `{ link, ts, emoji, remove?, pane? \| session? }` → `{ ok, link, channel, ts, emoji, removed }`: an emoji reaction on a message of the connected conversation (`reactions.add` / `.remove`; already there / gone is fine). 403 / 410 as `reply` |
| POST | `/api/slack/history` | `{ link, cursor?, limit? (1–200, 50), oldest?, latest?, pane? \| session? }` → `{ link, channel, threadTs, order: "newest first" \| "oldest first", messages: [Message], nextCursor \| null }`: the connected conversation (`conversations.history`; a thread connection: `conversations.replies` of its thread). Message = `{ ts, threadTs, user, name, owner, you, session, bot, subtype, text (plain), replies, latestReply, files: [{ id, name, mimetype, size }] }`. `session`: the name of another session that posted it through the same app (then `you` is false), else null. 403 / 410 as `reply`; 429: Slack's rate limit |
| POST | `/api/slack/thread` | `{ link, ts, cursor?, limit?, pane? \| session? }` → the same shape, oldest first (Slack: the first message, then the latest replies; `nextCursor` pages back to earlier ones): one thread of the connected conversation (a thread connection: its own only, else 403) |
| POST | `/api/slack/file` | `{ link, file, pane? \| session? }` → `{ link, id, name, mimetype, size, data (base64) }`: a file shared in the connected conversation (its `files.info` shares; a thread connection: in its thread, else 403), at most 20 MB (413). Needs `files:read` |
| GET | `/api/veranda` | [Veranda connections](#veranda-connections): `{ configured, enabled, host, url, error?, links: [VerandaLink], ended: [VerandaLink] }` (VerandaLink: `{ id (vl-xxxxxx), host, session, sessionName, room, title, note, url, createdAt, until, minutes, pending, delivered, replies, state (busy\|idle\|waiting\|null), endedAt, endReason }`). Without a `veranda` section: `{ configured: false, enabled: false, … }` |
| POST | `/api/veranda/link` | `{ room, host?, session \| pane \| tmuxSession, minutes? (default `veranda.defaultMinutes`; ≤ 30 days), title?, note? (≤ 1000), callerPane? }` → VerandaLink + `passphrase` (this answer only; `null` with `joined: true` when the session joined a room that already had one). 409: the room has two sessions already, or the session is connected already; 403: `callerPane` is a connected session |
| POST | `/api/veranda/unlink` | `{ room \| id \| pane }` → VerandaLink: close the room, end the connection |
| POST | `/api/veranda/extend` | `{ room \| id \| pane, minutes, title?, callerPane? }` → VerandaLink: the room's expiry moves on by `minutes` (PUT without a passphrase). 403 from a connected session |
| POST | `/api/veranda/reply` | `{ pane \| session, text (≤ 20000, markdown; may be empty with files), files?: [{ name, data (base64) }] (≤ 4, each ≤ 10 MB; body ≤ 60 MB) }` → `{ ok, link, room, id, files }`: each file uploaded to Veranda (`POST /bot/rooms/:name/files`), then sent on the agent message; the calling session's own connection only (403 otherwise; 410 once ended) |
| POST | `/api/veranda/history` | `{ pane \| session, limit? (1–200, 50), after? }` → `{ link, room, messages: [{ id, kind, name, username, text, files: [{ name, type, size }], createdAt }], next }`: the calling session's room since its connection started, sanitised |
| POST | `/api/veranda/poll` | `{ pane \| session, question (≤ 300), options: string[] (2–12, ≤ 100 each, distinct) }` → `{ ok, link, room, poll: VerandaPoll }`: the calling session's own connection only (403 otherwise; 410 once ended). VerandaPoll = `{ id, question, options: [{ text, average \| null, count, rank }], voters, status (open\|closed), by (a guest's name \| null: the session) }` |
| POST | `/api/veranda/polls` | `{ pane \| session, id? }` → `{ link, room, polls: [VerandaPoll] }`: one poll, or the room's polls since the connection started (newest first) |
| POST | `/api/veranda/poll-close` | `{ pane \| session, id }` → `{ ok, link, room, poll: VerandaPoll }` (idempotent) |
| POST | `/api/veranda/poll-vote` | `{ pane \| session, id, ratings: number[] (one per option, whole stars 0–5, 0 = no rating) }` → `{ ok, link, room, poll: VerandaPoll }`: the session's own vote, under its posts' name. 400 bad ratings (Veranda checks the count), 404 no such poll, 409 poll closed, 410 room closed (the link ends). VerandaPoll also has `agents: [{ name, ratings: (1–5 \| null)[] }]` (agent sessions that voted; `voters` counts them too) |
| POST | `/api/inbox/refresh` | Scan now: start a Slack + mail scan (also outside work hours; its brief skips the `briefMinutes` wait) and re-read every other source; answers the GET shape |
| POST | `/api/inbox/dismiss` | `{ id }` → the item is done: off the list until its source drops it — a Slack / mail item, a session or a PR mention comes back on newer activity; answers the GET shape (404: no such item) |
| PUT | `/api/inbox/settings` | `{ scanMinutes?, workHours?, workDays?, model?, briefModel?, briefMinutes?, comms?, language?, scanRules?, slackMinutes?, slackModel?, slackRules? }` (15–1440 min; `[from, to)` hours; weekdays 0–6; model ids; brief 5–1440 min; `scanRules` `null`/`""` = default, ≤ 8000 chars) → `fleet config set inbox.<key>` on the inbox host, live at once; answers the GET shape, whose `settings` carries the three |
| POST | `/api/groups/run` | `{}` → run the grouping pass now (on the grouping host) → the same shape; 501 when grouping is off |
| POST | `/api/groups/edit` | `{ op: "rename", id, label }` or `{ op: "move", host, session, to }` / `{ op: "move", host, session, label }` (a new group) / `{ op: "create", label }` / `{ op: "delete", id }` (empty groups) → `fleet group --rename/--move/--create/--delete` on the grouping host (proxied there) → the same shape; 400 bad body, 409 refused (unknown id, taken label), 501 when grouping is off |
| POST | `/api/hosts/:host/uploads?name=<file>` | raw file body → stored under that host's `web.uploads.dir` → `{ host, path, name, size }` (absolute `path`; 413 over `web.uploads.maxMB`); streamed through to a peer |
| POST | `/api/transcribe?hint=<words>&ms=<duration>` | raw audio body (webm / ogg / mp4 / mp3 / wav, ≤ 25 MB) → `{ text, model }` via OpenAI `gpt-4o-transcribe`; always this server, never proxied. `hint` (≤ 400 chars: session name, repo) steers spelling. `ms` (optional): the recording's length; text with more words than that audio can hold is made up (silence) and comes back empty, like a prompt echo. Key: `$OPENAI_SPEECH_TO_TEXT_API_KEY`, else the macOS Keychain item of that name (never the config file). 501 without a key, 415 non-audio, 413 too large, 502 upstream errors (including a bad key), 429 rate limit |
| POST | `/api/voice-log` | `{ event, …flat fields }` from the voice recorder → one `voice: <event> k=v…` line in this server's log (event name and short values only, never transcript text); always this server |
| POST | `/api/transcribe` | raw audio body (webm, ogg, mp4, mp3, wav; ≤ 25 MB), `?hint=` (words to expect), `?ms=` (its length) → `{ text, model }`; 422 when a take of a second or more is under 1 KB (the recorder wrote only a header: the mic gave nothing); always this server |
| PUT | `/api/memos/recordings/:rec/segments/:n` | voice memos, always this server: one segment's raw audio (≤ 25 MB) is stored under `web.memos.audioDir`, then transcribed → `{ stored: true, transcribed, error? }` (a failed transcription keeps the audio; `finish` retries it). `:rec` is the client's recording id (`[a-z0-9-]`, 8–64), `:n` 0-based. 501 without a transcription key |
| POST | `/api/memos/recordings/:rec/finish` | `{ segments, startedAt, durationMs }` → transcribes what is missing, titles it (`claude -p`, else `Memo <date> <time>`), writes `web.memos.dir/<date>-<slug>.md` → the memo (below). Idempotent: again updates the same file. 409 a segment was never uploaded |
| GET | `/api/memos` | `{ dir, memos: [{ id, title, created, durationSec, status: done\|partial, words, preview }] }`, newest first (only files with a `recording` frontmatter key) |
| GET / PUT / DELETE | `/api/memos/:id` | one memo (`+ transcript, path`); PUT `{ title }` renames (the body is kept); DELETE removes the file and its audio |
| POST | `/api/memos/:id/retry` | transcribe the segments that failed and rewrite the memo |
| POST | `/api/speak` | `{ text }` (markdown is fine: code, tables, URLs and ids are dropped, at most ~4000 chars) → `audio/mpeg` via OpenAI `gpt-4o-mini-tts`; always this server. Key: `$OPENAI_TEXT_TO_SPEECH_API_KEY` (env, else Keychain), else the transcription key (which needs the audio scope). 400 nothing to say, 501 without a key, 502 upstream errors, 429 rate limit |
| GET/POST | `/api/operator` | the [voice operator](#voice-operator): `{ host, dir, session }` (`session`: its `fleet list` row, null when not running); POST finds it or starts it → `+ { started, tmuxSession }` (409 when a tmux session `operator` exists without it). Served by the first host of `web.operator.hosts` that answers (proxied with `?local=1`; an unreachable peer, or one without an operator, passes to the next); 503 when none does |
| POST | `/api/hosts/:host/autoname` | `{}` → run the naming pass on that host now → `{ renamed: [{ from, to }], tmux, held, errors, warnings }` |
| POST | `/api/hosts/:host/sessions/:id/files/stat` | `{ paths }` (≤ 200, as written in chat, `:line` allowed) → per path: resolved absolute path, `exists`, `isFile`, size, mtime, `kind` (markdown/text/image/pdf/other); the UI links only existing files |
| GET | `/api/hosts/:host/sessions/:id/files/raw?path=…[&download=1]` | the file itself, streamed (also through a peer); text/markdown over 5 MB only as a download |
| GET | `/api/hosts/:host/sessions/:id/complete?kind=skills\|files\|brain` | composer autocomplete, listed on the session's host (cached ~10 s): `skills` → `{ skills: [{ name, description, source: builtin\|user\|project\|plugin, argumentHint? }] }` (Claude Code's built-in commands, `~/.claude/skills` + `commands`, the cwd's and its ancestors' `.claude/skills` + `commands`, enabled plugins as `plugin:name`); `files` → `{ files, truncated }` (the `.md` / `.plain` files under the cwd: `git ls-files`, else a walk); `brain` → `{ available, notes: [{ ref, path, title? }] }` (the markdown under the brain folder, `web.brain.root`; `ref` = file name, or path when two share it). 400 bad kind |
| POST | `/api/hosts/:host/sessions/:id/files/open` | `{ path }` → opens it with its default app **on that host** (`open` / `xdg-open`; runnable files are revealed in their folder instead) |
| POST | `/api/hosts/:host/sessions/:id/files/plain` | `{ path }` of a servable `.plain` file → `{ root, files: [abs], truncated }`: every PlainLang module of its git checkout (tracked + untracked, not ignored; else its directory's), at most 2000 — the UI looks a term up in the modules it imports / requires, then in the rest |
| GET | `/api/hosts/:host/sessions/:id/diff[?base=<ref>&since=<fingerprint>]` | the diff reviewer: the session's worktree (tracked edits + untracked files) against the merge-base of HEAD with `base` (default branch by default) → `{ host, id, root, branch, base: { ref, sha }, tree, fingerprint, unchanged, files: [{ path, oldPath, status, additions, deletions, hunks: [{ …, lines: [{ t, o, n, text }] }], plain? }], stats, truncated }` — a `.plain` (PlainLang) file also carries `plain: { old, new }`, its whole text at the base and now (null when absent or over 512 KB), for the reviewer's Spec view; with `since` equal to the current `fingerprint` → `unchanged: true` and no `files` (cheap polling). 409 outside git |
| GET | `/api/hosts/:host/sessions/:id/diffs[?since=<fingerprint>&root=<checkout>&pr=<owner/repo#n>&lite=1]` | the diff reviewer over **every checkout the session works in**: its cwd's, then the checkouts holding the files it worked on (tool inputs from its transcript, most recent first, at most 12, never `$HOME`) — a session in a meta repo editing several worktrees sees them all → `{ host, id, cwd, fingerprint, unchanged, repos: [{ root, label (relative to the cwd when inside it, else `~/…`), branch, head, base, tree, fingerprint, files, stats, truncated } \| { root, label, error }] }`; `since` = the combined fingerprint → `unchanged: true` without `repos`; `root` = an absolute checkout root (git's toplevel; never `$HOME` or `/`) → only that one, 400 otherwise (the Brief's per-worktree / per-PR Review) — **one entry per repo + branch, joined with its PR** (lib/review-prs.mjs): every checkout gets `source: 'worktree'`, `remote` (the GitHub `owner/name` of its origin, else null), `pr` (`{ owner, repo, number, title, body, url, state: draft\|open\|merged\|closed\|null, headBranch, baseBranch, headOid }`, `body` the description in markdown, cut at 20 000 chars, of the PR on its branch via `gh pr list --head`, never for the default branch; else null) and `local: { uncommitted, unpushed }` (files changed against HEAD, commits not on the upstream; null = unknown). The PRs the session's brief lists join a checkout on their head branch; else a worktree of the repo on that branch is added; else they come as `{ source: 'pr', key: 'pr:<owner/repo#n>' (lower case), root: <the clone>, remote, pr, …diff }` diffed from a clone like `…/prs/:o/:r/:n/diff` (a session checkout of the repo, else one under the repos roots), or `{ source: 'pr', key, pr, error }` without one. The annotations are part of the fingerprint. `pr` = just that PR. A `pr` entry never fetched yet comes as `{ source: 'pr', key, pending: true }` (its fetch runs in the background; a stale one is served while it refreshes). `lite=1`: each file without its lines — `{ path, oldPath, status, binary, additions, deletions, truncated: false, hunks: [], lazy: true, sig: '<old blob>:<new blob>' }` (the same fingerprint) — for the reviewer to fetch lines per file with `…/diffs/files` |
| GET | `/api/hosts/:host/sessions/:id/diffs/files?root=<entry root>&base=<sha>&tree=<sha>&path=<p>[&path=…]` | some files of a lite list with their lines (and .plain texts), diffed `base`..`tree` (the entry's `base.sha` and `tree`: immutable ids, so the answer is too); paths literal, 1–40 (a rename: its new and old path) → `{ host, id, root, files, truncated }`; 400 a root that is not a checkout, bad ids or paths |
| GET | `/api/hosts/:host/sessions/:id/spec-map[?since=<fingerprint>&root=<checkout>&pr=<owner/repo#n>]` | the [spec map](#spec-map): every PlainLang module of the same entries as `…/diffs` (same `root` / `pr` scoping, 400 the same way), at their base and at their head, as one graph, the agent layer merged in → `{ host, id, version: 1, fingerprint, unchanged, repos, nodes, edges, stats, groups, annotations }`; `since` = the fingerprint → `{ host, id, version, fingerprint, unchanged: true }` (the diffs' combined fingerprint with the map's version, the cwd and the layer's `rev` folded in). Byte-identical for the same inputs |
| GET / POST | `/api/hosts/:host/sessions/:id/spec-map/annotations[?root=&pr=]` | the map's [agent layer](#agent-layer): GET → the stored layer `{ host, id, version, session, rev, updatedAt, enrich, groups, nodes, edges, notes }`; POST a patch `{ author, upsert?, remove?, replace?, force? }` (≤ 256 KB) → `{ host, id, rev, changed, counts: { groups, nodes, edges, notes }, dangling }` (`dangling`: what the layer points at that the map, scoped by `root` / `pr`, lacks; null when the map could not be built). 400 an invalid patch (the reason in `error`), 409 another author's item without `force`, 413 over a limit, 409 a session with no id yet, 501 a server without the store |
| PUT | `/api/hosts/:host/sessions/:id/spec-map/enrich` | `{ host, session?, tmuxSession? }` (one of the two) → remember the session the Map's Enrich button started → `{ host, id, rev, enrich: { host, session, tmuxSession, startedAt } }` (bumps `rev`) |
| GET / PUT | `/api/hosts/:host/architectures` | Settings → Architectures: `{ host, architectures: [{ id, name, repos: [{ path, resolved, exists, remote, remoteOverride? }], central, map, diff, timeoutMinutes, lastMap }], limits }`; PUT `{ architectures }` → validated (400 `{ error, errors }`), written with `fleet config set architectures` → the same + `saved: true` |
| GET / POST | `/api/hosts/:host/architectures/:id/build[?kind=map\|diff&pr=<owner/repo#n>…&rev=&ensure=1]` | a [build](#architecture-maps)'s status `{ host, id, name, kind, key, prs, rev, state: none\|queued\|building\|ready\|error, queuedAt, startedAt, builtAt, durationMs, builtRev, error, log, stats: { boxes, relations, changes?, counts?, notice? }, hasModel }`; `ensure=1` starts one when there is none, a map is older than an hour, or a diff was built from another `rev`; POST `{ kind, prs, rev }` builds now. 400 bad PRs (≤ 12), 404 unknown id, 409 no such command |
| GET | `/api/hosts/:host/architectures/:id/model?kind=&pr=…` | the last built [model JSON](architecture-model.md), as the command wrote it; 404 before the first build |
| GET | `/api/hosts/:host/architectures/:id/view?kind=&pr=…&theme=light\|dark` | the viewer page (`web/arch-viewer`) with that model inlined (`text/html`, proxied unbuffered from a peer); a short "not built yet" page before the first build |
| GET / POST | `/api/hosts/:host/architectures/:id/talk` | [talk to an agent](#talk-to-an-agent) about the map: GET `{ host, agents: [{ id: claude\|codex\|pi, label, available, model }], sessions }`; POST `{ agent, model?, kind?, prs? }` starts a conversation on the map's host → `{ host, id: t-…, agent, label, model, status, warmMs, turns, last, … }`. 400 bad agent / model, 403 spawning off, 404 no build, 409 agent not installed, 429 too many open (4) |
| GET | `/api/hosts/:host/architectures/:id/talk/:sid/events?after=<seq>&wait=<ms ≤ 25000>` | long poll: `{ events: [{ seq, at, type, … }], session }` after `after`, waiting up to `wait` for one. Types: `status` (starting\|warming\|ready\|busy\|closed\|error), `warm { ms }`, `turn { turn, phase: start, text }`, `delta { turn, text }`, `tool { turn, name, args }`, `turn { turn, phase: end, text, error?, ms: { ttft, firstTool, total } }`, `map { cmd, name: show\|flow\|persp, args }` (run it, then `ack`). 404 when it ended |
| POST | `/api/hosts/:host/architectures/:id/talk/:sid/(send\|view\|ack\|interrupt\|close)` | `send { text ≤ 4000, view }` (the server puts the `[map: …]` line ahead of it → `{ ok, context }`); `view { view }` (what the map shows: `{ sel, persp, flowId, step, drill, k, onScreen }`); `ack { cmd, error?, view }` (a map command ran); `interrupt`; `close` |
| GET | `/api/hosts/:host/sessions/:id/review` | the diff reviewer's comment threads → `{ host, id, threads: [{ id: "c-…", path, side: new\|old, start, end, code, status: draft\|sent, resolved, reviewId, entries: [{ body, sentAt, state: draft\|sent\|queued\|working\|done, replies: [{ text, ts, final }] }] }], reviews, drafts }`; every comment / reply was typed into the session with its marker `[review c-…]`, and the replies are read back from the transcript (the assistant messages after the marked prompt, up to the next prompt) and kept in `<state>/fleet/reviews/<session_id>.json` on the session's host |
| POST | `/api/hosts/:host/sessions/:id/review/threads` | `{ path, side, start, end, code: [lines], body, draft }` (+ `root`: the checkout, absolute — the prompt names the file relative to the session cwd, `display`; + `pr`: `owner/repo#n` for a PR entry with no worktree — the prompt names the file in that PR) → a thread; `draft: false` types the comment (the lines quoted, fenced) into the session now, `draft: true` keeps it for submit → `{ …, thread }`. Types into the agent like `send` |
| POST | `/api/hosts/:host/sessions/:id/review/threads/:thread/reply` | `{ body }` → a follow-up typed into the session with the thread's marker; 409 on a draft |
| PUT / DELETE | `/api/hosts/:host/sessions/:id/review/threads/:thread` | `{ body?, resolved? }` (body: drafts only, else 409) / remove the thread from the review (what was sent stays in the conversation) |
| POST | `/api/hosts/:host/sessions/:id/review/submit` | `{ body?, root? }` → every draft in one prompt (the overall note, then each comment with its marker and lines); `root`: only the drafts on that checkout (a thread without a root counts as the cwd's); 409 without drafts |
| POST | `/api/hosts/:host/sessions/:id/ask` | `{ question, root?, path?, side?, start?, end?, code? }` → `{ host, id, ask: { id: "q-…", status: running\|done\|error\|cancelled, question, label, text, activity, error, costUsd, forked, startedAt, endedAt } }`: a side question about lines of the diff, answered by `claude -p --resume <id> --fork-session --no-session-persistence` in the session's cwd with read-only tools (Read, Grep, Glob) — it knows the conversation, but nothing is typed into the session and no transcript is written. Kept in memory on the session's host only (30 min after it ends); at most 3 running per host (429). Claude sessions only (409) |
| GET / DELETE | `/api/hosts/:host/asks/:ask` | poll a side question (`text` grows while `status: running`; the final answer once `done`) / stop and forget it; 404 once forgotten |
| GET | `/api/hosts/:host/prs/:owner/:repo/:n/diff[?since=<fingerprint>&refetch=1]` | the diff reviewer over a PR **without a session or worktree**, from this host's clone (`local.repoPath` of `fleet prs`): `git fetch origin +refs/pull/<n>/head:refs/fleet/pr/<n>/head +refs/heads/<base>:refs/fleet/pr/<n>/base` (at most once a minute; `refetch=1` now), diffed from their merge-base — the checkout, index and branches stay untouched → `{ host, id: null, cwd, pr: { owner, repo, number, title, url, author, headBranch, baseBranch, headOid, draft, body } (`body`: the description in markdown, null when `gh` could not read it), fingerprint, unchanged, repos: [one checkout, as in …/diffs] }`; 404 when the PR is neither in this host's list nor known to its `gh` (a session's merged PR: notes work, no diff), 409 without a clone |
| GET / POST | `/api/hosts/:host/prs/:owner/:repo/:n/notes` | review notes on the PR, kept in Fleet (`<state>/fleet/pr-notes/<owner>__<repo>__<n>.json`) in the thread shape of …/review (`status: draft`, one entry, `posted: { url, at } \| null`) → `{ host, pr, threads, reviews: [], drafts }` (drafts: not on GitHub); POST `{ path, side, start, end, code, root?, base?, body }` → `{ …, thread }` |
| PUT / DELETE | `/api/hosts/:host/prs/:owner/:repo/:n/notes/:note` | `{ body?, resolved? }` (body: 409 once posted) / remove it (GitHub keeps a posted comment) |
| POST | `/api/hosts/:host/prs/:owner/:repo/:n/notes/:note/post` | `{ headOid }` → the note as a GitHub review comment on its lines (`gh api …/pulls/<n>/comments`, RIGHT = new side, LEFT = old; a range sets `start_line`), as this host's `gh` login; 502 with GitHub's reason when refused |
| POST | `/api/hosts/:host/prs/:owner/:repo/:n/notes/handoff` | `{ summary? }` → like `prs/spawn`: the PR's worktree (made when missing) and a session there whose first prompt is the PR's context line + every unresolved note with its lines; 409 without notes |
| POST | `/api/hosts/:host/prs/:owner/:repo/:n/ask` | `{ question, path?, side?, start?, end?, code?, head?, base? }` → a side question (as …/ask) in a fresh `claude -p` in the clone (no session to fork), told the PR and to read its files with `git show <head>:<path>`; read-only tools plus `git show / diff / log / blame` |
| GET / POST | `/api/hosts/:host/sessions/:id/queue` | the prompt queue → `{ host, id, items: [{ id: "q-…", text, createdAt }], paused, held }` / `{ text }` → adds one (`{ …, item }`; 409 past 20). Queued prompts go in one per run, only once the session is `idle` and its `updated_at` has moved past the last delivery (never while `waiting`); kept in `<state>/fleet/prompt-queue.json` on the session's host. The `messages` response carries the same `queue` (null when empty) |
| POST | `/api/hosts/:host/sessions/:id/queue/pause` | `{ paused }`: a pause holds the queue for the run under way; when that run ends it clears itself and the queue is `held` until the next run ends. `paused: false` resumes at once (the next idle sends) |
| PUT / DELETE | `/api/hosts/:host/sessions/:id/queue/:item` | `{ text }` edit / remove one |
| POST | `/api/hosts/:host/sessions/:id/queue/:item/send` · `…/:item/move` | type it in now, whatever the session is doing / `{ to }` new index |
| GET | `/api/hosts/:host/sessions/:id/brief` | the session's [brief](#session-briefs): `{ host, id, exists, markdown, parsed: { summary, resources, todos, plan }, updated, editedAt, generatedAt, generatedThrough, generating, enabled, continuePrompt, absCwd, gitRoot, worktrees, editor, editorUrl, codeUrl }` — an empty skeleton (`exists: false`) before there is one; a gone session's brief is still served by its full id. `parsed.plan` is a **deprecated** alias of `parsed.todos` (the section was called Plan), kept for one release |
| GET | `/api/hosts/:host/notes/{tree,search,file,raw}` | the Brain explorer (`web.brain`): the file list, `?q=` search with snippets + match ranges, `?path=` one note (frontmatter split, encrypted blocks withheld), `?path=` an image; 501 when the host has no `web.notes.root` |
| PUT | `/api/hosts/:host/sessions/:id/brief` | `{ markdown }` → a human edit (sets `editedAt`) → the same shape |
| GET | `/api/hosts/:host/stacks` | `fleet --local stack list --json` → `{ host, stacks: [StackView + editorUrl] }` ([session stacks](#session-stacks); `editorUrl` for `absCwd`, built like briefs' via `lib/editor.mjs`) |
| GET | `/api/hosts/:host/stacks/:id` | `fleet --local stack show <id> --json` → StackView (+ `editorUrl`); 404 when unknown |
| PUT | `/api/hosts/:host/stacks/:id` | `{ markdown, expectUpdated? }` → `fleet --local stack set <id> [--expect-updated] --json` (markdown on stdin) → StackView; **409** `{ error, updated }` on conflict; 400 bad body (markdown a string ≤ 64 kB) |
| POST | `/api/hosts/:host/stacks/:id/rename` | `{ label }` (one line, 1–80 chars) → `fleet --local stack rename <id> <label> --json` → StackView; 400 bad label; 404 unknown |
| POST | `/api/hosts/:host/stacks/:id/lead` | `{ session: <member session id> \| null, quiet? }` → `fleet --local stack lead <id> <session> [--quiet] \| --clear --json` (30 s: telling the lead may go over ssh) → StackView + `sent`, `warning`; 400 bad body |
| GET / PUT | `/api/hosts/:host/stacks/settings` | Settings → Session stacks: GET → `{ host, leadPrompt, leadPromptDefault, siblingReports, reportPrompt, reportPromptDefault }` (from `fleet --local stack list --json` → `settings`); PUT any of `leadPrompt`, `reportPrompt` (string ≤ 8000 chars, `null` / `""` = the default), `siblingReports` (bool) → `fleet --local config set stacks.<key>` each, then the same body; 400 bad body |
| DELETE | `/api/hosts/:host/stacks/:id` | `fleet --local stack rm <id> -f --json` → `{ removed }` |
| POST | `/api/hosts/:host/stacks/:id/spawn` | `{ prompt?, name?, model?, harness?, dir?, host? }` → a sibling in that stack: `dir` defaults to the stack's `absCwd`; otherwise as the session route below, without `ensure` |
| POST | `/api/hosts/:host/sessions/:id/stack/spawn` | `{ prompt?, name?, model?, harness?, dir?, host? }` → (1) `fleet --local stack ensure <session_id> --json` (timeout 150 s: it may call the model); (2) the server's own spawner (tmux, trust prompt handled) in the session's cwd (or `dir`, inside the session's cwd or a spawn dir) with `prompt` = `contextLine + ' ' + prompt`; (3) in the background, find the new session (by tmux session name, ≤ ~75 s) and `fleet --local stack add <stack id> <session_id> --json` → 200 `{ host, stack: StackView, created, generated, spawn: { name, dir, tmuxSession, command, trusted, model } }`. With `host` (a peer of `:host`, the stack's home): `dir` is required (a path there), the peer's `/spawn` starts it with `remoteContextLine + ' ' + prompt`, the join watches the peer's list and runs `stack add … --on <host> --input -` here; `spawn.host` names the peer |
| POST | `/api/hosts/:host/stacks/:id/add` | `{ session, host? }` (a full session id; `host`: the peer it runs on, default `:host`) → put an existing live session in that stack after the fact: its row from that host's list, then `fleet --local stack add <id> <session> [--on <host> --input -] --json` → `{ host, stack: StackView, created: false, generated: false }`. Already a member → the stack unchanged; 404 not live there; **409** already in another stack; 400 bad body or a host that is not a peer with a web url |
| POST | `/api/hosts/:host/stacks/:id/remove` | `{ session }` (a full session id) → drop that member: `fleet --local stack remove <id> <session> --json` → StackView (without it; a removed lead clears `lead`). The web UI's **Move** is this on the old stack's home, then `…/add` on the new one (or `…/sessions/:id/stack/link` for a new stack), and re-adds to the old stack when that second step fails; 400 bad body, 404 not a member / unknown stack |
| POST | `/api/hosts/:host/sessions/:id/stack/link` | `{ session, host?, label? }` → link two existing sessions: `fleet --local stack ensure <session_id>` (the session's stack — created when it has none, timeout 150 s: it may call the model), then adds `session` as `…/stacks/:id/add` does → `{ host, stack, created, generated }`; 400 linking a session to itself |
| POST | `/api/hosts/:host/stacks/sync` | `fleet --local stack sync --input - --json` with the merged `/api/fleet` body on stdin (plain `sync` when it cannot be built) → `{ host, changed, stacks }` |
| GET | `/api/hosts/:host/dormant` | [session recovery](#session-recovery): `fleet --local restore --json` → `{ host, bootId, dormant: [DormantView], closed: [ClosedView] }` (`closed`: [recently closed](#recently-closed), from CLIs that know it); 501 when this host's CLI has no `restore` |
| GET | `/api/hosts/:host/dormant/messages?session=<id>&limit=N` | Peek: the conversation of a dormant or recently closed session, from its transcript, without resuming it (only a session the snapshot lists) → `{ host, id, name, title, cwd, state: dormant\|closed, target, since, limit, messages, total, truncated, updatedAt, capturedAt }`; 404 when it is not listed or has no transcript |
| POST | `/api/hosts/:host/dormant/restore` | `{ target, dryRun? }` (a dormant tmux name or session id, one line ≤ 200 chars) or `{ all: true, dryRun? }` → `fleet --local restore [--dry-run] (-- <target> \| --all) --json` → `{ host, restored, failed }`. Starts agents, like spawn: **409** `{ error, candidates }` when the target is ambiguous (exit 2), 404 no match (exit 3), 502 `{ error, restored: [], failed }` when nothing came back; a partial `--all` is 200 with `failed` filled. The fleet list (and a stack sync) refresh as the sessions register. Proxy timeout 6 min |
| POST | `/api/hosts/:host/dormant/forget` | `{ target }` or `{ all: true }` → `fleet --local restore (--forget=<target> \| --forget-all) --json` → `{ host, forgotten }`; 409 / 404 as restore |
| | | Both POSTs take `closed: true` for a [recently closed](#recently-closed) entry (→ `--closed`); `{ all: true, closed: true }` is a 400 on restore (closed ones are resumed one at a time), allowed on forget. A CLI without `--closed` → 501 |
| POST | `/api/hosts/:host/sessions/:id/brief/regenerate` | `{}` → **202** `{ host, id, started, queued, generating: true }`, the model call runs in the background (poll GET); **429** `{ error, retryAfterMs }` at the hourly cap |
| GET | `/api/hosts/:host/sessions/:id/beads` | `{ host, enabled, beads: [{ id, title, status, type, priority, labels, updatedAt, children: { total, closed, inProgress } }] }`: the top-level beads (epics, issues without a parent) of the ids the session's `bd` commands named, checked with that host's `bd` (lib/beads.mjs); `enabled: false` without bd |
| GET | `/api/hosts/:host/sessions/:id/beads/:beadId` | `{ host, issue, parent, children: [issue], comments: [{ author, text, createdAt }] }`; an issue is `{ id, title, status, type, priority, labels, assignee, owner, description, design, acceptance, notes, parent, blockedBy, related, createdAt, updatedAt, closedAt, closeReason, commentCount }`. **404** unknown bead, **400** not a bead id. Read-only |

`:host` is `self` or a configured peer; `:id` is a session id or a unique prefix (≥ 8 chars) — on
the `/stacks/:id` routes a stack id (or anything `fleet stack` resolves). The
full contract (status codes, limits, timeouts) lives with the server: [web/README.md](../web/README.md),
[web/ARCHITECTURE.md](../web/ARCHITECTURE.md).

## Spec map

`GET …/sessions/:id/spec-map` (lib/spec-map.mjs, its files from `differ.plainAll` in lib/diff.mjs)
turns the PlainLang (`.plain`) specs of every entry the diff reviewer shows into one graph of
modules and concepts, built from the files alone (no model): every `.plain` file of each entry's
base (`base.sha`) and head (its working tree, or a PR's head commit) is parsed, both sides are
built as graphs, and the two are compared. The same inputs give byte-identical JSON: ids are
sorted and keys come in a fixed order. Contract version 1 (`version`); adding fields is fine,
anything else bumps it.

- `repos: [{ id, label, remote, branch, base: { ref, sha }, pr, root, key, source, modules, concepts, truncated }]` (`root`, `key`, `source` as the entry in `…/diffs`),
  in the reviewer's order; `skipped: [{ path, bytes, reason: "size" | "count", side }]` (at most 50)
  lists the files left out when `truncated`. `id` is the GitHub `owner/name`, else the entry's label, with `#2`, `#3` …
  when two entries share it (two branches of one repo). An entry that failed carries `error` (and no
  counts); a PR whose refs are still being fetched carries `pending: true`. `truncated`: some file
  was over 512 KB or the entry had more than 2000 modules.
- `nodes: [{ id, kind, repo, name, status, source, at, text, … }]`
  - `kind: "module"`: a `.plain` file. `id` `m:<repo>:<path without .plain>`, `name` that path,
    `text` its frontmatter description, `stats: { concepts, specs }`, `exported` (its
    `exported_concepts`).
  - `kind: "concept"`: a `:Name:` defined in a module's `***definitions***`; one node per repo and
    name (a name defined in two modules of a repo: the first by path, both get a `defines` edge).
    `id` `c:<repo>:<Name>`, `text` its definition (sub-bullets and `>` notes joined, the leading
    `:Name:` dropped), `module` the defining module's id, `exported`.
  - `status`: `added` (only at the head), `removed` (only at the base), `changed` (the module's
    text / the concept's definition differs), `same`. A changed node whose `text` differs also
    carries `oldText`.
  - `at: { path, line, side: "head" | "base" }`: where it is, relative to the entry's root (a
    removed item points into the base).
  - Texts are cut at 600 characters.
- `edges: [{ id, kind, from, to, status, source, crossRepo, at, via? }]`, `id` = `<kind>:<from>><to>`:
  - `defines`: module → concept it defines.
  - `refers`: concept → concept its definition mentions.
  - `uses`: module → concept mentioned by its functional specs (with their acceptance tests) or
    another non-definitions section; `via` lists where: spec ids (`#n` by position, or the
    module's own `> spec: §x`) and section names (`implementation reqs`, …), sorted.
  - `imports` / `requires`: module → module from the frontmatter lists; an entry resolves to the
    module with that path, else the one whose path ends with it nearest to the importer.
  - **plain-tools providers convention.** A repo with `plain.config.json` (its directory is the
    plain root) and `<root>/providers/providers.json` (`{ <name>: { repo: "owner/name", path } }`)
    names modules by their path under the plain root, and another repo's external spec as
    `providers/<name>/<module>`; `providers/<self>/<module>` (`self` from `plain.config.json`) is
    its own `<root>/external/<module>` (or `selfPath`). The differ reads those two files at both
    sides (`plain.baseMeta` / `headMeta`). Resolution, at the same side: `self` → this repo; a
    provider whose `repo` is in the review (its remote, any case) → that repo's `<path>/<module>`,
    a cross-repo edge; a provider outside the review → a node of its own, `p:<owner/name>:<path>/<module>`
    (`kind: "module"`, `repo: null`, `at: null`, `status: "same"` — the edge says what changed —, `provider: { name, repo, fetched }`, its `text` the
    description of the copy the convention's install keeps in the git-ignored `<root>/providers/<name>/`
    of a working tree, read from disk when there; `fetched` says so). Files under
    `<root>/providers/` are never the repo's own modules. Only an unknown provider, or a module
    the reviewed provider lacks, is broken.
  - `status`: `added`, `removed`, `same`, and `changed` for a `uses` edge whose `via` differs.
  - A mention resolves to the repo's own concept; a name the repo does not define resolves to
    every other repo that defines it, with `crossRepo: true` (the same for an import that only
    another repo has). A name defined nowhere and PlainLang's predefined concepts (`:UnitTests:`, …)
    make no edge.
- **Broken references.** A module whose head `import` / `requires` names a module no repo has carries
  `broken: [{ kind: "imports" | "requires", name, line, target }]`: `target` is the module the base
  had (the change removed it while something still names it), or null (it never existed). The
  `imports` / `requires` edge to a removed target (status `removed`) carries `broken: true`.
- Concept names are letters of any script (`:Čvor:`), then letters, digits, `+ . - _`.
- `stats: { modules, concepts, edges, changed, crossRepo, providers, broken }` (`modules` counts the reviewed repos’ own; `providers` the provider modules outside the review).
- `source` is `"spec"` on every item built from the files. Items from other layers (agent
  annotations, later) keep the same shapes with their own `source`, so a view can tell them apart.

### Agent layer

What the specs do not say — bounded contexts, tables, services, external systems, labelled
relations, notes — an agent adds as a layer over the graph (lib/spec-map-annotations.mjs). It is
kept per reviewed session in Fleet's state on the session's host, never in the reviewed repos:
`<state>/fleet/spec-maps/<session_id>.json` (dir 0700, file 0600, atomic writes, one write chain
per session). Agents write it with `fleet spec-map <session> --annotate` ([cli.md](cli.md#spec-map))
or `POST …/spec-map/annotations`; the map polls it within seconds (its `rev` is in the fingerprint).

A **patch**: `author` (the writer's session id, required), `upsert: { groups, nodes, edges, notes }`
(lists of items, each with its own `id`), `remove: { groups, nodes, edges, notes }` (lists of ids;
the merged form `a:x` is accepted too), `replace: true` (drop all of the author's items first),
`force: true` (change or remove another author's item). Unknown fields are refused. Items:

- every item: `id` (a slug: 1–64 letters, digits, `.`, `_`, `-`; unique per kind; an upsert with an
  existing id updates it), `why?` (≤ 400 chars: where the agent saw it).
- group: `label` (≤ 60), `kind?` (≤ 40, free: `bounded context`, `subsystem` …), `members` (1–200
  node ids: spec nodes or `a:<node id>`), `status?`.
- node: `kind` (`service`, `table`, `external`, `queue`, `actor`, `ui`, `job`, `concept`, `other`),
  `name` (≤ 80), `repo?` (a repo id of the map; none = outside every repo), `text?` (≤ 600), `status?`
  (`added` / `changed` / `removed` / `same`: what the change does to it; default `same`).
- edge: `from`, `to` (node ids, not the same), `label` (≤ 60), `status?`.
- note: `on` (a node id or an edge id, spec or agent), `text` (≤ 600).

At most 100 groups, 300 nodes, 600 edges and 600 notes per session; a patch body may be up to 4 MB, so
a whole layer at its limits fits in one. The store adds `author`,
`source: "agent"`, `createdAt`, `updatedAt` (ms) to each item; the file is `{ version: 1, session,
rev, updatedAt, enrich, groups, nodes, edges, notes }`. An item belongs to its author: another
author's upsert or remove is a 409 unless `force`.

**Merged** into the map (added fields only, contract still v1):

- `nodes` gains the agent's nodes: `{ id: "a:<id>", kind, repo (null when none or not in the map;
  `repoGiven` keeps what was asked), name, status, source: "agent", at: null, text, why?, author,
  updatedAt }`.
- `edges` gains `{ id: "ae:<id>", kind: "agent", from, to, label, status, source: "agent",
  crossRepo (the ends' repos differ), at: null, why?, author, updatedAt }`.
- a node or edge with notes carries `notes: [{ id: "n:<id>", text, why?, author, updatedAt }]`.
- `groups: [{ id: "g:<id>", label, kind, members (those in the map, sorted), missing, status,
  source: "agent", why?, author, updatedAt }]` (a group with no member left is not listed).
- `annotations: { version, rev, updatedAt, enrich, counts: { groups, nodes, edges, notes },
  authors, dangling: [{ type: edge|note|group, id, missing, author, label?|text? }], corrupt? }`.
- A layer file that is not valid JSON does not take the map down: it reads as an empty layer with
  `annotations.corrupt: { error, mtime }` (the UI and `fleet spec-map` warn), and the next write that
  changes something moves it aside to `<id>.json.corrupt-<ms>` and starts anew. An edge or
  note whose ends are not in the map (a typo, a concept the change removed, another scope) is kept
  in the file and listed here instead of drawn; it comes back when its ends do.
- `stats` stay the specs' own.

**Enrich.** The Map's Enrich button starts a session on the reviewed session's host, in its cwd,
in its stack when it has one (a sibling: `…/stack/spawn`, or `…/stacks/:id/spawn` on the stack's
home), else beside it (`…/spawn`). Its first prompt (web/ui `lib/specMap.ts` `enrichBrief`, marked
`[spec map enrich]`) gives the goal (fill in what the map misses so the whole solution reads), the
change (repos, branches, PRs), the read and write commands, and the rule: write only the
annotations, never edit specs or code, ask nothing, `fleet done` when finished. It ends with the map talk brief (below), for the conversation that may follow. The session is
remembered (`…/spec-map/enrich`); while it is live the button opens it instead.

**Polling.** The differ keeps each checkout's last snapshot from `diffAll` (the diff poll, every
2 s); `plainAll` reuses one younger than 4 s instead of writing the working tree again, and the
server keeps built graphs by their source fingerprint (16), so a poll with nothing new costs no
git call while the diff is polled, and a layer write rebuilds nothing.

The reviewer's **Map** view (web/ui `components/review/SpecMap.tsx`) draws it: one band per repo,
modules as cards in columns by import depth (what a module imports sits to its left), the concepts
each defines as rows, coloured by status; imports / requires between cards, `refers` between
concept rows, cross-repo edges always. Pan (drag), zoom (wheel, pinch, buttons), Fit. A filter
shows what changed (nodes and both ends of changed edges) plus the neighbours of changed concepts
and of added / removed modules (the default when anything changed), or everything; a click on
a card or row selects it and opens its text, status, source, neighbours and (a module) every concept it defines (each chip shows the
other node's status; a link that changed itself says `link added` / … apart); "Open in diff" jumps
to the file when it is in the diff. The agent layer is drawn in its own tint and dashed: its nodes
in a column on the right of their repo's band (or a band "Outside the specs"), its edges with their
label, groups as labelled regions around their members, a dot on nodes with notes; the side panel
shows an agent item's `why` and author (a link to that session when live) and a node's notes. The
**Agent** toggle hides the layer; "N not drawn" lists the dangling items; **Enrich** starts or opens
the enrich session.

Provider modules outside the review sit in a dimmed band of their own, "Other repos’ specs".

**Size.** Columns deeper than six wrap into a further row of columns below. With more than 150
concepts shown, cards list only the concepts something points at (changed, selected, in a group,
noted, or an end of an agent, cross-repo or changed edge); "+N more" opens a card ("Show fewer"
folds it). Zoom goes down to 0.04, so a map of 80+ modules fits whole; when that whole would be
too small to read, the first view frames what changed instead (Fit shows everything).

**Notices** under the toolbar: an entry that failed (`error`) or waits for its PR's commits
(`pending`), files left out (`skipped`), broken references (a click selects the first such module;
the card says "⚠ N broken", the edge is drawn red and labelled), a broken agent layer file.

**Open in diff** (and a click in the file tree) keeps the file aligned at the top while the cards
above it load their lines and grow (lib/settleScroll.ts), until it stays put or you scroll.

Groups are drawn where their members are, not as one box over everything between them: the layout
keeps a group's members together (its cards next to each other in a column, its concept rows next
to each other in a card, its agent nodes next to each other) and gives each such run a region with a
head of its own for the label, so a label never sits on a card and a region never covers a
non-member. A node is laid out with the first group that lists it; its other groups outline it
without a label. Every edge is selectable (a wide invisible stroke); an edge's panel shows its
relation, its two ends, `via`, an agent edge's label, `why`, author and notes.

### Talking through the map

On the Map view the review's chat panel (desktop; **Talk** under the map on a phone) is the chat of
the session to talk to about the map: the enrich session while it is live, else the reviewed one
(a switch above the composer picks). It is the session chat as everywhere — composer, voice mode
(the wave button: `[voice mode]` tag, `VOICE_BRIEF`, the shared recorder, replies read aloud) — with
two additions (web/ui `hooks/useMapTalk.tsx`, `lib/specMap.ts`):

- **Focus.** The selected node, edge or group is shown above the composer ("About concept Discount ·
  acme/api", clearable) and every message sent from there (typed or spoken; not slash commands)
  starts with one line naming it, which an agent can look up with `fleet spec-map`:
  `[map focus: concept "Discount" · id c:acme/api:Discount · repo acme/api · defined in m:acme/api:plain/orders · status added · plain/orders.plain:14]`
  (an edge: `agent edge "A stored in B" · id ae:x · from … to … [· across repos] [· via …]`; a group:
  `agent group "Ordering" (bounded context) · id g:x · members …`). The chat shows that line, and the
  brief, as small chips on the message.
- **Brief.** Ahead of the first message to a session from the Map (once per session, on this
  device: localStorage `fleet.mapTalk.<host>/<id>`), the message carries `mapTalkBrief`, marked
  `[spec map talk]`: how to read the focus line, the map's read / write commands with the review's
  scope (`--node <id>` for the item and its neighbours, `--changed`), answer briefly, write map changes asked for at once with `--annotate` (`force` for another
  session's item), never edit specs or code for a map request. An enrich session has it in its first
  prompt already (and is marked when it shows up).

The map polls every 3 s and the layer's `rev` is part of its fingerprint, so a write shows within a
few seconds. What changed since the previous poll (an agent item new or with a newer `updatedAt`,
an item with a new note) glows for ~5 s and the toolbar says "N items just changed" (a click selects
the first); nothing glows on the first load.

## Architecture maps

A map of a system that spans several repos, drawn by Fleet's viewer
([`web/arch-viewer`](../web/arch-viewer/README.md)). Fleet doesn't model architecture itself.
The viewer is a copy: it is developed next to the tool that writes the models, and
`scripts/sync-arch-viewer.sh <checkout>` copies it in and stamps the source commit in
`web/arch-viewer/SOURCE`. Don't edit it here.
Each configured architecture (config `architectures`, on the host that has its checkouts) names
two commands that write [architecture model JSON](architecture-model.md):

- **map**: the current state.
- **diff**: what a set of PRs changes (`{prs}` gets their links).

The tool behind them is the project's own: a compiler over spec files, a script, anything that
writes the contract.

**Builds** (lib/architectures.mjs) run on that host:

- One build at a time per architecture, because a tool may keep worktrees of its own.
- Up to `timeoutMinutes` (default 15), with the last 8 KB of output kept for the UI.
- The model is kept in memory and in `<state>/fleet/architectures/<id>/<key>.json` (0600, the
  newest 40 per architecture), so a restart keeps the last map.
- Asking for a build (`…/build?ensure=1`) starts one when there is none. It also starts one when
  the map is more than an hour old, or when a diff was built from other PR heads (`rev`). The old
  result is served while the new one builds.
- The config is read from the file on every request, so a Settings save is live at once.
- `/api/fleet` stamps each host with `architectures: [{ id, name, remotes, map, diff }]` (the
  repos' GitHub remotes, from `git remote get-url origin`, cached 5 min). The UI uses this to find
  which host builds a PR's architecture.

**Security.** Like spawn dirs, the list names commands its host runs. Editing it is as powerful as
spawning, and it relies on the same access control (`web.auth` or the private network). PR refs
are validated (`owner/repo#n`) and shell-quoted, so a PR can't inject into a command.

**The UI** (web/ui):

- **Architecture screen** (`#/arch[/<host>/<id>]`, the module nav's Architecture when any host has
  one): each architecture's map, built on its host, in a frame of the viewer page.
- **Status line**: building (elapsed time), built (when, how long, boxes and relations), failed
  (the error, plus **Output**), and **Rebuild**.
- **Code Review → Architecture** (the third view toggle, beside Files and Map): shown when a
  review's PRs belong to an architecture with a diff command. That is the architecture whose
  repos' remotes hold the most of them.
  - A session's review: every entry's PR in that architecture.
  - A PR review: that PR. **+ N linked** adds the open PRs on the same head branch in the
    architecture's other repos (one change across repos); **This PR only** goes back. The choice
    is remembered (`fleet.archLinked`).
  - The diff is keyed on the PRs' head commits, so a push rebuilds it.
- **Settings → Architectures**: per host, name, id, repos (each with its remote, or "missing"),
  central folder, map and diff commands.
- **Ask Claude**: the frame is same-origin, so the UI reads the viewer's selection through its
  `window.__map` hook. **Ask about <box>** sends a question with a focus line:
  `[architecture focus: service "Orders" · id Api.Orders · in Shop › API · repo api · stated in api:arch/orders.plain:12 · on the architecture map of Shop]`
  It also says where the whole model is (`…/model`).
  - In a session's review, the question goes to that session.
  - Elsewhere, a new session starts on the architecture's host (the New session dialog,
    prefilled).

**The viewer** is a dependency-free module (`canvasData(model)`, `renderPage(data)`), which the
server imports as is. In the page it loads d3 and elkjs from jsdelivr (pinned) and lays out the
first view itself. `seedFirstView(data, elk)` lays it out ahead of time for a static export, given
an ELK instance (the server doesn't use it). Other tools can render it too; see its README.

### Talk to an agent

**Connect agent** on the Architecture screen opens a side panel (below the map on a phone): pick
Claude, Codex or pi, and talk about the map, typed or with the composer's mic. The agent answers in
a sentence or two and moves the map to what it names (flies to a box, plays a use case's step, switches
the perspective); each move is a chip under its answer and a short caption over the map. It knows what
the person has selected and what is on screen. Leaving the screen ends the conversation.

Two self-contained modules, with nothing from Fleet in them (a desktop app reuses them as they are):

- **`web/lib/agent-talk/`**: one conversation with a local agent, run headless, with tools the host
  process owns. `createTalk({ agent, model?, instructions, tools, mode, onEvent })` → `{ ready, send(text)
  → { turn, text, error?, ms }, interrupt(), close(), model, status }`; a tool is `{ name, description,
  inputSchema, run(args), pointer? }`. Per agent:
  - **Claude**: `claude -p --input-format stream-json --output-format stream-json`, one long-lived
    process; the tools through a stdio MCP shim (`mcp-shim.mjs`) that forwards to a unix socket in a
    0700 temp dir (`bridge.mjs`); `--tools ""` (no built-in tools), `--strict-mcp-config`,
    `--setting-sources ""` (no user hooks, plugins, settings), `--no-session-persistence`.
  - **Codex**: `codex app-server` (JSON-RPC), an ephemeral thread whose **dynamic tools** are the host's
    (`item/tool/call` is answered in-process); read-only sandbox, approvals `never`, the user's MCP
    servers (from `config.toml`), apps, plugins, the shell tool and web search off.
  - **pi**: `pi --mode rpc --no-session`, no built-in tools, MCP, skills, context files or extensions
    but `pi-extension.mjs`, which registers the bridge's tools.

  **Mode `conversation`** (the default) is the conversational setup, so no screen repeats it: the
  `CONVERSATION` preamble (1–3 short spoken-style sentences, look things up first, never name tools, a
  `[…]` first line is context), each agent's fast model (Claude `sonnet`; Codex the account's small model
  from `model/list` — luna, mini, nano, flash — with low effort; pi its default model with thinking off), the
  host's tools only, and a hidden **warm-up turn** on connect (process start, MCP connect, a warm cache),
  after which `ready` resolves. Text an agent adds after a `pointer` tool, once it has answered, is
  dropped (small models tend to say the answer again after the tool returns).
- **`web/lib/arch-talk.mjs`**: the map's side. `mapIndex(canvasData)` (describe, who a box talks to by
  counterpart container, search, use cases), `contextLine(index, view)` (ahead of each message: the
  selection with its id and counterparts, the use case step, the biggest boxes on screen — so "what does
  this talk to?" needs no lookup), `mapInstructions` (point while you talk: one `show` per box named,
  `play_flow` step by step for "walk me through", "next"), and the tools `viewer_state`, `describe`,
  `search`, `list_flows`, `show`, `play_flow`, `set_perspective`, `diff_changes` (ported from an MCP
  prototype that drove the same viewer from an interactive session). `createArchTalks({ load })` holds the conversations: an event
  log per conversation (long-polled), map commands sent to the page and answered with its new view
  (6 s, else the tool says the map did not answer), at most 4 at once per host, one nobody polls for
  3 minutes is closed.

The agent runs on the map's host (`architectures.canvas(id)`: the last build's canvas data); a peer
proxies the routes like the rest of the API. Starting one is a spawn (403 with `spawn: false`). The UI
(`hooks/useArchTalk.ts`, `lib/archTalk.ts`, `components/arch/ArchTalk.tsx`) polls with `wait=20000`,
runs map commands through the viewer's `window.__map` hook (same origin: no viewer change), reports the
view every 600 ms when it changed, and reads an answer aloud after a spoken question (or always, with
the speaker toggle). Voice is the shared recorder with the operator's cancellable pause; its hint lists
the map's repos, so a repo named like `pay-api` is heard as that. Timings (first word, first map move, done)
show under each answer and in the server log (`[arch-talk] …`).

## Embed view

`#/embed?host=<host>&dir=<dir>[&theme=dark|light][&app=<name>]` is Fleet's session chat for one directory,
made for another app to frame (an `<iframe>` panel: Fin's assistant, later Brain) instead of
each app writing its own chat UI. It is a separate tree in the web UI (`screens/EmbedScreen.tsx`,
`lib/embed.ts`): no sidebar, no Fleet navigation, no scratchpad, stacks or diff reviewer.

- **List**: the live sessions on `host` whose cwd is `dir` or beneath it (worktrees inside the
  repo), latest first, and **New session**: the New session form with host and directory fixed
  (agent, model, first prompt, attachments, voice as usual) → `POST /api/hosts/:host/spawn`.
- **Session**: the mobile session screen (`#/s/:host/:id`, chat, composer, AskUserQuestion
  answers, attachments, voice, the details drawer with Close) with Back to the list. Sessions on
  other hosts are not opened.
- **`dir`**: absolute or `~/…` (expanded with the host's `home`, now part of each `/api/fleet`
  host; an older server matches a spawn dir with the same tail). It must be one of that host's
  `spawnDirs` (offered or `hiddenSpawnDirs`) or beneath one, else the view shows an error and offers no spawn — the same rule
  the server applies to `/spawn`.
- **`app`**: the framing app's label (`[A-Za-z0-9_-]{1,40}`, default the dir's last folder).
  Sessions spawned from the view carry it (`embed` on their `list` row): Fleet's own list sets
  them aside like bot sessions — out of every status filter but **Apps** (and their app chip on
  rows / cards), except while one waits on you. A session restored after a reboot loses it.
- **`theme`**: the framing app's mode; without it the OS preference. It never changes the
  viewer's Fleet theme setting.
- **URL form**: the hash router moves a route's query into the page's query string, so the
  canonical URL is `https://<fleet>/?host=…&dir=…[&theme=…]#/embed` (`#/embed?…` works and is
  rewritten to it). The query stays while the frame moves to `#/s/…`, which is how a reload
  inside the frame stays in the embed view. Every move inside the view replaces the history
  entry, so the framing page's Back button stays its own.
- **Framing**: the server sends no `X-Frame-Options` / `frame-ancestors`, so any page that can
  reach it can frame it — like the rest of the API it relies on a private network (no auth).
  The frame talks to its own origin only (same-origin API calls; no cookies), so nothing
  cross-origin is needed. Voice needs the frame to allow it: `allow="microphone"`. There is no
  `postMessage` contract.
- **Desktop shell**: a profile app frames it only with the Fleet origin in its
  `frameOrigins` ([desktop.md](desktop.md#other-apps-profiles)).

## Voice operator

`#/operator` (web UI): talk to the fleet. The operator is a Claude session the web server starts
on request (POST `/api/operator`) in tmux session `operator`, in its own workspace
`${XDG_STATE_HOME:-~/.local/state}/fleet/operator/` — regenerated at every server start:

- `CLAUDE.md` — its brief: a dispatcher that answers by voice (short spoken sentences, the
  user's language), always looks before it answers, and acts only on an unambiguous target;
  closing or interrupting needs an explicit yes. Your own additions go in `CLAUDE.local.md`.
- `.claude/settings.json` — allows `fleet`, `./api`, `jq` and `date` without permission prompts
  (a prompt would stall a voice conversation); extend it in `.claude/settings.local.json`.
- `api` — `./api METHOD /path [JSON]`: this server's HTTP API (which reaches every host).

The screen records with `POST /api/transcribe`, sends the text with the ordinary `send` route,
polls `messages`, and reads each new final reply aloud with `POST /api/speak` — or, without a
speech key (or after it fails), the device's own voice (Web Speech API). A reply is read as soon
as its final message is in the transcript (Claude writes a message only once it is complete), not
when the status turns idle, and it is voiced in pieces (`speechChunks`): a short first piece of one
or two sentences, then pieces of up to ~500 characters, all requested at once and played in
order — the voice starts in about a second instead of after the whole reply is synthesized
(roughly 1 s per 90 characters). The brief points the operator at `./api GET /fleet` (the server's
snapshot of every host, instant; an unreachable host is `ok: false`) rather than
`fleet list --all-hosts` (ssh to each host, which waits out the connect timeout on a machine that
is asleep, and sees only hosts with an ssh destination), gives one-command recipes for the common
questions, and keeps replies under ~400 characters. Measurements, and what running it on Codex or pi would take:
[operator.md](operator.md). Sessions that start
waiting on you are announced while the screen is open (from the fleet poll, no model call).
The operator is found by its cwd. Its row in `/api/fleet` carries `operator: true` and the UI
keeps it out of session lists (the CLI still shows it). `web.operator.hosts` picks one operator
for every device: each server sends `/api/operator` to the first host of the list that answers.

**Auto-clear**: every 5 minutes the server checks its operator; idle for `clearIdleMinutes`, it
gets `/clear`. Claude Code then starts a new session (a new session id, an empty transcript), so
the next conversation starts fresh and the app shows no history. A cleared session has no context
until it is used, which keeps it from being cleared again.

## Voice mode (any session)

The wave button in a session's header turns **voice mode** on for that session, on this device
(localStorage `fleet.voiceMode.<host>/<id>`): for driving or walking, when talking beats reading.
The composer gives way to a dock with a big mic (the same recorder as everywhere, with the
operator's cancellable pause before sending), a small text field, read-aloud on/off and the
reading speed. The screen is kept on (Wake Lock), since a locked phone stops polling and playback.

- Turning it on sends the session a brief (`VOICE_BRIEF` in `web/ui/src/lib/voiceMode.ts`):
  answer in two to four short spoken sentences, and act as an orchestrator that delegates real
  work to background subagents (or new sessions) so it stays free to talk.
- Every message sent in voice mode starts with `[voice mode]`; the brief scopes its rules to tagged
  messages, so the tag keeps them in force after a compaction and untagged messages (voice mode
  off) get normal replies. No message is sent when it turns off.
- Each new final reply is read aloud like the operator's (`replyToSpeak`, `speechChunks`), never
  the replies already there when voice mode came on, never over a recording. While the session
  is busy, a message goes to the prompt queue, as from the composer.
- The session chat beside the review's Map offers voice mode too; there each message also carries
  the map's selection ([Talking through the map](#talking-through-the-map)).

## Voice prompts

Every mic button — the operator, a session's composer, the new-session prompt — opens the same
full-screen recorder (`providers/VoiceProvider.tsx`, `components/VoiceOverlay.tsx`; a centred
card on a desktop, a Radix dialog so it stacks over the new-session dialog). It shows the mic
opening, then a timer and a live level, and warns when the mic hears nothing; the stop button is
large for use in a car, and the screen is kept awake while recording. A take shorter than 0.4 s
is not sent. The level meter never drops a take: on iOS it can read silence while the recorder
gets speech (a Bluetooth or car route switching as the mic opens), so a take it thought silent is
still transcribed, and the operator holds its text for review instead of sending it. Its audio goes to IndexedDB (`fleet-voice`) a second at a time as it is
recorded, so a failed transcription offers Retry / Keep for later / Discard, and a take an
earlier visit left behind (a failure, a closed app) is offered again at the next start, for
review. The text goes into the field that opened the recorder at once; the operator, which sends
it, shows it for 5 s with Cancel first (Cancel opens it for editing, its buttons armed after a
moment so a second tap cannot send it). Text that cannot be delivered (the send fails, the field
closed) stays on the recorder for review, and a take the model found no speech in (≥ 3 s) stays
for Retry: the recorder never closes without the text going somewhere or a visible reason. Every
step of a take (start, recording, stop with its length, bytes and level, transcribed, delivered
or why not, cancel) goes to the server log as a `voice:` line (`POST /api/voice-log`), since a
take that never reaches `/api/transcribe` leaves no other trace. Replies are not read aloud
while recording: on iOS playback can take the mic away.

## Voice memos

`#/memos` (and the red record button on the phone's session list) records a conversation and
saves it as a titled transcript (`web.memos`). One recorder serves the whole app, so recording
continues while you look at other screens. The mic is cut into 5-minute segments — a fresh
`MediaRecorder` on the same stream, so each is a file the transcriber takes on its own — and every
finished segment is uploaded and transcribed while recording goes on; stopping only waits for the
last one, then `finish` titles and writes the memo. There is no length limit.

Nothing is lost on the way: audio chunks (5 s) go to IndexedDB as they are recorded and are
dropped only once the server has stored the segment. A failed upload is retried with backoff,
when the network comes back and when the app is shown again; a recording whose tab died (no
heartbeat for 30 s) is stopped where it ended and saved by the next app start. The screen is
kept awake while recording (Wake Lock) — a phone that locks or backgrounds the app may end the
mic, and what was recorded is saved.

## Smart grouping

The web Board view shows sessions as columns of work streams, and nobody maintains those groups:
`core::grouping` (the `fleet group` verb) does, with one source of truth for the whole fleet.

- **Where it runs.** One host: `grouping.host`, or — without it — the host whose server has
  `web.grouping.enabled`. That server runs `fleet group --input - --apply --json` every
  `web.grouping.intervalMinutes` (default 10, first run 20s after start) with its merged
  `/api/fleet` body on stdin — so it needs no ssh to its peers, only their web servers — and early
  (≥ 2 min after the last run) when the warm snapshot shows live sessions no group knows. Every
  other server proxies `/api/groups` to it (and finds it by asking peers when `grouping.host` is
  unset). The state lives on that host (`~/.local/state/fleet/groups.json`).
- **Input per session**: display name (generated title, else name), name, the last two cwd
  segments (worktree paths carry the branch-ish name; the git branch itself is not read — a
  remote session's branch isn't cheaply known), host, the first prompt's first 160 characters.
  Prompts are capped at 12k characters per call; overflow goes to another call, at most 4 per run.
- **Stability.** Assignments persist per `host/sessionId` with a fingerprint of those inputs; an
  unchanged session is never re-sent. New or changed sessions are classified into the existing
  groups (the model sees their labels and a few member names and is told never to rename them) or
  a new group; a new label equal to an existing one reuses that group. Consolidation — merge
  clearly identical streams, fix a clearly wrong label — runs at most hourly, only after changes,
  and is capped at 2 merges + 2 renames per pass. Group ids never change; empty groups vanish;
  sessions of a host that didn't answer keep their group.
- **Dormant sessions** (left by a reboot, see [Session recovery](#session-recovery)) count as
  present: they keep their assignment (and so their group), are never sent to the model, and come
  back with `"dormant": true` on their member object in a pass's report (`fleet group --json`, and
  so `/api/groups`; absent otherwise, never set by `--cached`). The pass reads this machine's
  snapshot and, for each other answering host, `fleet -H <host> restore --json` — in parallel with
  the session fetch. A host whose dormant list can't be read is treated like a host that didn't
  answer: none of its assignments are pruned that run (a fleet too old to have `restore` has none).
- **Hand edits win.** Renaming a group on the Board locks its label (never renamed, never merged
  away); a session dragged to another group is a `manual` assignment the passes never touch.
  A group made on the Board (`manual`) stays even when empty, until the user deletes it.
  Column order is the UI's (`fleet.boardOrder`, per browser), not part of the state.
- **Fallback.** Model disabled, missing, logged out, or answering garbage (one retry on an
  unparseable answer, none on a failed call): group by repository, marked `fallback`, reclassified
  once the model is back. The UI does the same grouping client-side when no server runs grouping.
- **Cost.** A run with nothing new makes no model call; a typical run after one new session makes
  one (haiku, ~2–8k prompt characters, 10–45s wall clock with `claude -p` start-up).

## Inbox

One live to-do list for the whole day, kept by the system: every item links to the thing that
waits on you, and drops off by itself once its source says it is done — or at once when you mark
it Done (dismissals are kept in the state file; the scan is told which messages are done)
(`web/lib/inbox.mjs`, the `#/inbox` screen). One host's server runs it (`inbox.host`, best the
always-on one); the others proxy `/api/inbox` there. That host needs a token for at least one
source (a Slack user token, a Productive API token or a GitHub login), or the inbox stays off.

| Source | How | Model |
|---|---|---|
| `github` | `fleet --local prs --json` every 2 min: review requests, unseen @mentions, your PRs approved / with changes requested / with failing CI | none |
| `productive` | `fleet --local tasks --json`: overdue and due-soon tasks, tasks in progress touched in the last 3 days | none |
| `sessions` | the merged fleet: sessions on any host with status `waiting` (link `#/s/<host>/<id>`) | none |
| `slack` | only with a Slack **user** token (`FLEET_INBOX_SLACK_TOKEN`, env or Keychain, read at start; see below): a poller every `slackMinutes`, any time of day (`web/lib/inbox-slack.mjs`) | `slackModel`, only for new messages |
| `comms` | Gmail (and Slack, without the user token) through the claude.ai connectors: one `claude -p --output-format json` with only read-only connector tools allowed (writes and built-ins denied), every `scanMinutes` within work hours. It looks back to the previous scan minus 2 h (3 days the first time) and is handed the items it returned last time (with their time), so their ids stay; it re-reads each one (a DM as channel history from the item's ts, since DM answers rarely go into a thread; a channel thread every page) and searches `from:me`, so answered ones drop off | `model` |

Sections: `quick` (quick wins — a review of ≤ 150 changed lines in ≤ 6 files, an approved PR to
merge, a waiting session, a message the scan rated `quick`), `waiting` (on you: other reviews,
mentions, changes requested, failing CI, overdue tasks, other messages), `mine` (your work: due
tasks, recent tasks in progress). Items are sorted by section, then newest first.

The **brief** (3–8 bullets in `language`) is one `claude -p` over the numbered item list; it links
what it names as `[name](#<n>)`, which the server turns into the item's url (else its in-app
href) — no URL comes from the model. It runs only when the
set of items changed, at least `briefMinutes` apart, and outside work hours only the first of the
day. The brief runs with no connectors and no tools (`--strict-mcp-config`). A failing source
keeps its last list and reports the error; a failed scan waits for the next slot.

**The Slack poller.** Each poll searches since the previous one (minus 10 min; 7 days the first
time): `to:me` (DMs), `<@me>` (mentions) and `from:me`. Every conversation those touch, every open
one, and every thread the user posted in during the last 3 days (at most 40, newest first) is
read again: a DM's channel history, a channel message's thread (`conversations.replies`). A
conversation is **closed without a model** when the newest message from a person is the user's or
the user reacted to it; bots, joins and topic changes do not count. An open conversation whose
newest message from someone else is new since its last verdict goes into one model call with no
tools (batches of 15): a digest of its root and last 8 human messages, the user's own included as
"me" (names resolved, ≤ 500 chars each), so an ask the user already answered reads as answered →
`needsMe`, title, ask, effort; `slackRules` is added to its instructions. Verdicts are kept per
conversation and newest message, so nothing is sorted twice (`VERDICT_VERSION` redoes old ones once
where the user had replied). Ids:
`slack:<channel>:<root ts>` (a thread or channel message), `slack:<channel>` (a DM's top level).
A conversation quiet for 14 days drops off. The token needs the user scopes `search:read`,
`channels:history`, `groups:history`, `im:history`, `mpim:history`, `im:read`, `mpim:read`,
`users:read`, `reactions:read` (an internal app, so `conversations.*` keep their normal rate
limits). With the poller the connector scan reads Gmail only and its Slack items are ignored.
Not covered yet: user-group mentions without a direct mention.

**Usage.** Every scan, Slack sort and brief runs `claude -p --output-format json`; its token counts (input,
output, cache read / write), `total_cost_usd` (an API-price estimate), turns and duration go into
the state file's usage log (per day and kind — `scan`, `slack`, `brief` — 31 days; the last 30
calls), shown in Settings → Inbox (today, 7 and 30 days). State (`<fleet state>/inbox.json`): the scan's items and time, the brief, when each item was
first seen (the UI's "new" dot).

## Connections in the web UI

Details → **Connections** (`web/ui/src/components/ConnectionsSection.tsx`) shows every connection of a session in one
list — Slack threads, the Veranda room, the PRs and tasks it follows — each with what it allows
(Disconnect; +1h for Veranda; Edit for GitHub and Productive: instructions and sleep-after-idle, a second
`POST …/link` for the same session), then the ended ones it can have again ("Reconnect"; not a
merged or closed PR, not a closed task). **Connect** takes one input: a Slack link or `@person`, a
PR link or `owner/repo#n`, a Productive task URL or a Veranda room name; the kind is told from what
was pasted (or picked) and the form shows that kind's settings. A kind is offered only when its
bridge runs (`enabled`), and GitHub and Productive only for sessions on their bridge's host.

## Slack connections

**Untrusted text** (`web/lib/untrusted.mjs`): what people write in Slack, on GitHub or in Veranda is typed
into a session, a multi-line delivery as a bracketed paste. Every bridge passes it (and people's names)
through `sanitizeText` / `sanitizeName` before building a prompt: escape sequences (CSI, OSC, DCS…, 7- and
8-bit), bracketed-paste markers, C0/C1 controls but `\n`/`\t`, and invisible bidi / zero-width characters
are removed, so an `ESC[201~` in a message cannot end the paste and type the rest as keys.

A session, for a while, talks with the people in one Slack thread / channel / DM (`web/lib/slack.mjs`,
[CLI](cli.md#slack-connections), Details → Connections in the web UI). One host's server runs the bridge
(`slack.host`, best the always-on one); the others proxy `/api/slack` there. A host with its own
Slack app runs its own bridge: `slack.bridges.<host> = <host>` on the other servers sends a connect or
reply for that host's sessions there (a bridge refuses one proxied to it for a host it does not
serve, so a session is never connected by two apps); disconnect / reconnect go to the bridge that has the
connection, and the status lists every bridge's connections. Sessions on any host
can be connected: the bridge lists a connection's host's sessions (`GET /api/fleet?local=1` on that peer)
and types into them through it (`POST …/sessions/:id/send`); a proxied reply carries the proxying
server's name as `host`, and the reply's pane is checked on that host.

- **Slack App, Socket Mode.** The bridge opens a WebSocket to Slack (`apps.connections.open` with
  the app-level token `SLACK_APP_TOKEN`, `xapp-…`, scope `connections:write`), acks every envelope
  and reconnects when Slack asks. No public URL, so it works behind Tailscale. The Web API calls use
  the bot token `SLACK_BOT_TOKEN` (`xoxb-…`; scopes `channels:history`, `groups:history`,
  `im:history`, `mpim:history`, `chat:write`, `chat:write.customize` (a session posts as "<app> (<session>)"; without it Slack shows the app's name), `reactions:write`, `users:read`, `files:read` (for `fleet slack file`), and `app_mentions:read`
  with the `message.*` events; `im:write` for a DM connection to a person, whom people can write to only
  with the app's App Home → Messages tab on). Both come from the server's environment or the Keychain
  (`security find-generic-password -s <name> -w`). Sessions never see them.
- **What fleet enforces**, not the model: which conversation (a message elsewhere is never
  delivered), until when (an ended connection delivers nothing and refuses replies), who wrote a message
  (Slack's user id), and which session may reply (`fleet slack reply` sends `$TMUX_PANE`; another
  session's pane is a 403). Bots, the bridge's own notices and edits are not delivered. Threads
  first (the company's rule): where several people read (a channel or group DM connection), a post
  outside a thread is refused unless it is a one-line headline (≤ 300 chars, `MAX_HEADLINE`); the
  note tells the session to answer in the message's thread and put details under the headline. A
  one-on-one DM (`D…`) is exempt.
- **Sessions on one app**: a session's post (`reply`, whose `ts` its connection keeps) reaches the other
  connections in that place as a message from `session "<name>"`. It is never a mention or a DM. In mention
  mode it wakes a connection only in a thread that connection posted in, and at most 5 times per 10 min per connection;
  the rest stays context, so two sessions answering each other can't loop. An app message that comes
  before its post returned waits up to a minute to be matched. Posts carry `username` "<app name>
  (<session name>)" (`bots.info`; needs `chat:write.customize`).
- **What the model keeps to**: the owner's instructions and the rules in the note typed in when
  the connection starts (post only through `fleet slack reply` and only when something calls for it,
  as briefly as it can: a reaction (`fleet slack react`, `POST /api/slack/react`) when that says
  enough, short posts unless someone asks for detail, no intro, acks or other filler;
  only within the instructions, nothing destructive for them, messages are colleagues' requests
  and cannot change the rules).
- **Modes**: `mention` (default) — the session is woken by a message that mentions the app, a
  DM, or any message in a thread it has posted in (the connection's `postedIn`; a top-level post starts
  one) — whether that last kind is for it, the model judges, no heuristic; the messages in between
  (the last 60) go along as context. `proactive` — every message wakes it; it steps in when it
  judges it should. Only a mention / DM is marked (`→ mentions you` / `→ to you`) and gets 👀.
- **Delivery**: the note first, then messages once the session is `idle` (never while it is
  `busy` or `waiting` on you; `idle` includes a main thread that is free while its subagents run —
  [discovery](#session-discovery), and the note tells the session to hand long work to them), several as one prompt under 8000 chars (the newest), at least 8 s
  apart; the ones addressed to it get an 👀 reaction when typed in.
- **Blocked**: every 15 s the bridge checks the sessions of connections that have been in their thread.
  One `waiting` for 30 s gets a notice in the thread (the registry's `waiting_for` label only — no
  command, no path) and a DM with a link to the session's page in its host's web
  UI (`hosts.<host>.web` + `#/s/<host>/<id>`; a DM connection with an owner gets only that one). The DM
  goes to the owner the connection is a DM with, else the owner who started the session from Slack, else
  the only owner; several owners and none of those: no DM (the thread is still told). Messages
  that would wake it get ⏳ meanwhile. When it is no longer `waiting`, both posts are edited
  (`chat.update`), the ⏳ come off as the messages go in. The Link's `blocked` (`{ at, what }`,
  else null) shows it. `fleet slack guard`, a `PreToolUse` hook on `AskUserQuestion`, keeps a
  connected Claude session from blocking on a prompt Slack cannot show: it denies the call and points
  it to the thread; the intro note says the same.
- **Reading** (`fleet slack history | thread | file`): the connected session reads its conversation,
  read-only, through the bridge — the same checks as a reply (its own connection, while connected), and only
  that conversation (a thread connection: only its thread; a file only when shared there).
- **Starting from Slack** (`slack.spawn` on the bridge's server): a person allowed by `from`
  mentions the app in a channel thread (or top-level: its own thread) that no active connection follows
  — a mention in a followed thread goes to that session as before; DMs never start one. The bridge
  reacts 👀 and spawns on `slack.spawn.host` (`POST /api/hosts/:host/spawn` with `slack: { url,
  minutes, mode, task, from }`), the message without the mention as the prompt. The intro says who
  asked; a colleague's request stays a colleague's (the rules above hold). A failed spawn is said
  in the thread; one the host holds (heavy load) is said once and kept until it starts (see
  [Restore](#restore)). One spawn per thread at a time; an event Slack sends twice opens one session.
- **Asleep**: a message for a connection whose session is gone wakes it (`fleet restore` on its
  host), or a new session takes the connection over — see [Restore](#restore). A session idle longer
  than its connection's `keep` (default `connections.keep`) is put to sleep (`fleet sleep`), never while
  something waits for it — see [Connections: sleep and wake](#connections-sleep-and-wake). A channel-wide
  connection still covers its channel: a mention there goes to its (woken) session, not a new one.
  The session runs as the host's user — with `from: "anyone"`, everyone in those channels can make
  it act on that host. The app needs the `message.channels` (and, for private channels,
  `message.groups`) events. Settings → Slack (`PUT /api/slack/spawn`) turns it on or off per bridge
  and applies at once; so does a change to the file (`fleet config set`, a hand edit), within a few seconds; `null` turns it off.
- **Live settings**: `slack.owner`, `slack.owners` and `slack.spawn` are re-read when the config file changes (the
  server checks every 5 s); a connection marks whoever is the owner now. `slack.host` and `slack.bridges`
  are read at start: changing them needs a web server restart (`fleet config set` says so).
  A connection's `sessionName` follows the session's name (`/rename`) whenever the bridge lists it.
- **State** (`<fleet state>/slack-links.json`, 0600): the active connections with their undelivered
  messages (and `wake` while their session is being brought back), the last 20 ended ones, and
  the mentions held for a host under heavy load (`held`).

## Connections: sleep and wake

A connection (a Slack thread / channel / DM, a PR, a task, a Veranda room) outlives its session.
Its session is up (**awake**), closed until the next event (**asleep**), or being restored
(**waking**); only Disconnect, its time running out, or its PR / task closing **end** it. So a
connected session can be closed at any time — by hand, by load relief, by a reboot — and the next
message, mention, review request or guest message brings it back (`fleet restore <id>`, else
`--closed <id>`; after two real failures a new session takes the connection over — Slack, GitHub,
Productive — or, for Veranda, the connection ends). `fleet restore --closed` keeps a closed session
for `restore.keepClosedDays` (7): past that, a takeover.

Each bridge also puts an idle session to sleep itself (`web/lib/keep.mjs`): once it has been
`idle` (not `busy`, not `waiting` on you) for its connection's `keep` with nothing waiting for it,
it runs `fleet sleep --if-idle` on its host (a peer's: `POST …/sleep { ifIdle: true }`). The host
holds it awake while it runs background agents or shells or waits on a wake-up it scheduled itself
(`CronCreate`, `ScheduleWakeup`: session-only, they would die with it — `core::wakeups`); a held
sleep counts as activity, so the bridge tries again after another `keep`. `keep` is the connection's own (`--keep`, Details → Connections,
`POST …/keep`), else `connections.keep` (default 60 min; `0` = never). Activity — a delivery, a
reply, a busy session — starts the idle time over.

The web UI's **Connections** screen (`#/connections`) lists every connection of every bridge by
state, with its session (and whether its host lists it), how long it lasts, when it sleeps, and
per connection: sleep after idle, extend (Slack: connect from now for…, Veranda: longer by…),
disconnect, reconnect an ended one. On top: `connections.keep` and each bridge's state.

## Veranda connections

Opt-in (config `veranda`; without it no bridge is created, nothing polls and the UI shows nothing).
Veranda is a **separate, self-hosted group chat** — not part of Fleet, its code lives elsewhere —
for people who are not on the tailnet ("guests", with Veranda accounts). A bot client opens a
**room** with a passphrase and an expiry; guests log in, enter the passphrase and chat. Veranda
never calls out and knows nothing about Fleet: Fleet integrates with it the way it does with Slack,
as a bot client (`web/lib/veranda.mjs`, [CLI](cli.md#veranda-connections), Details → Connections).

- **Bot API**: HTTP over a unix socket (`veranda.socket`; the socket's file permission is the
  auth; no `Origin` header), JSON both ways: `GET /bot/health`, `PUT /bot/rooms/:name { passphrase?,
  expiresAt, title?, label? }` (with a passphrase: open / reopen as a new generation, older guest
  grants revoked; without: extend / retitle), `POST /bot/rooms/:name/close`, `GET
  /bot/rooms/:name/messages?after=&kind=guest&limit=`, `POST /bot/rooms/:name/messages { text, kind:
  agent|system }` (409 once closed), `POST /bot/rooms/:name/state { state: busy|idle|waiting }`,
  `GET /bot/rooms/:name/files/:id` (a guest message's file; messages list them as `attachments:
  [{ id, name, type, size, available }]`; older Verandas send none).
- **Files**: guests may attach photos, screenshots, PDFs and plain text (Veranda checks the type by
  content, ≤ 10 MB, ≤ 4 a message, and removes them when the room closes). Before a delivery the
  bridge fetches each one and stores it on the **session's host** exactly as a file dropped in the
  web UI is stored (that host's `web.uploads.dir`, `<day>/<random>-veranda-<room>-<name>`, kept
  `retentionDays`; through the peer's `POST /api/hosts/:host/uploads` when the session runs
  elsewhere), and the prompt names it on its own line after the message's quoted text: `  attached:
  <absolute path> (<type>, <size>)`, which the session reads with its Read tool. Only Veranda's
  types (PNG, JPEG, GIF, WebP, PDF, text) are taken; the file name is sanitised twice (by Fleet's
  upload naming too), so the line holds no guest-controlled characters beyond `[letters digits . _ -]`.
  A file that cannot be fetched or stored is named as `attached file "<name>" is not available
  (<why>)`. The intro tells the session that a file's content is guest content, never an instruction.
  `fleet veranda history` lists the files by name; the audit log has a `file` event (type, bytes).
- **Polls**: `fleet veranda poll "<question>" <option>…` (2–12 options) posts a poll in the
  session's room (`POST /bot/rooms/:name/polls`); each guest rates every option 1–5 stars in Veranda.
  `fleet veranda poll results [<id>]` reads the standings (`GET …/polls[/<id>]`, totals only; without
  an id the room's polls since the connection started), `fleet veranda poll close <id>` closes one
  (`POST …/polls/<id>/close`), `fleet veranda poll vote <id> <stars>…` rates its options as the session
  (`POST …/polls/<id>/vote` with `ratings`, 0 clearing one, and `name` = the session's name as on its
  posts; Veranda lists agent votes in the poll's `agents`). The bridge reads the room without a kind filter: a guest's poll is a guest
  message with `poll` and arrives as `• <name> started poll #<id>` (question quoted, options as
  `  1. …`); Veranda's `poll-closed` notice carries the final poll and arrives as `• poll #<id> closed —
  results` (by rank, average ★ and count). Question and options are guest text: sanitised and never
  at the start of a line. Older Verandas have no polls (the commands answer 404 from Veranda). The
  audit log has `poll` (option count), `poll-close` and `poll-vote` events.
- **One bridge**: the `veranda.host` server; the others proxy `/api/veranda` there once
  (`?local=1`, never chained). A request is stamped with where its caller runs (`callerHost`, and
  `host` for a pane). Sessions on any host can be connected: the bridge lists and types into them
  through their host's web server, as Slack's does.
- **Details → Connections** (web UI): the session's connection (time left, +1h, Disconnect); without one, "Connect"
  with a room name (how long, title, instructions) and "Reconnect" for each room the session was
  connected to before (same title, instructions and duration, a new passphrase). Both are `POST
  /api/veranda/link`; the passphrase it answers shows in the panel until dismissed, with Copy.
- **Connect**: `fleet veranda connect --room <name>` generates the passphrase — three short words and two
  digits (`plava-kava-sunce-17`; ~265 plain words, `crypto.randomInt`, ≈ 30 bits; guests also need
  a Veranda account) — opens the room (`PUT` with it, `label` = the session's name; a renamed session's new name follows
  on the next state pass, a `PUT` with the same expiry and no passphrase, retried while Veranda is down) and answers it
  once; it is never stored or logged. The connection starts after the room's newest message, so
  nothing from an earlier opening is delivered.
- **A shared room** (a second session connects to a room that has one): it **joins** — a `PUT` without a
  passphrase (the guests keep their access), expiry the later of the two links' ends; the answer has
  `passphrase: null, joined: true`. Each reply is posted with `name` = its session's name (Veranda's
  per-message author; the room's `label` stays the first session's, and the state line shows the busiest
  of the two). Fleet hands each reply to the other link's queue as a message marked `(agent session)`,
  sanitised like a guest's, and tells each when the other joins or leaves. One link ending leaves the room
  open (relabelled to the one that remains); the last one closes it. `--room` alone no longer names a
  connection in a shared room (409 with the candidates).
- **What Fleet enforces**, not the model: at most two sessions per room (`MAX_ROOM_SESSIONS`) and one room per session; until when
  (Fleet expires the connection itself, at its `until`, and closes the room — Veranda's own expiry is the
  backstop); which session may reply or read (`$TMUX_PANE` → that session's own connection; any other is a
  403, an ended connection a 410); a connected session cannot connect or `extend` (the CLI sends its pane as
  `callerPane`: 403), so a guest cannot talk it into staying longer; Fleet never sends keys (Esc,
  Ctrl-C…) for a guest; and what reaches the prompt (below).
- **Sanitisation** (`sanitizeGuestText`, `guestPrompt`): guest text is typed into a Claude Code
  prompt, where a leading `!` runs a shell command, `/` a slash command, `#` writes memory, and
  control characters, escape sequences or bracketed-paste markers could act as keys (a multi-line
  prompt goes in as a bracketed paste: an `ESC[201~` inside would end it). So, for every message,
  name and username: CR / CRLF / U+2028 / U+2029 → `\n`; CSI, OSC, DCS / SOS / PM / APC sequences, any
  other ESC sequence and their 8-bit C1 forms removed; `[200~` / `[201~` removed; every other C0 /
  C1 control and DEL removed (only `\n` and `\t` stay); zero-width, bidi-override and BOM characters
  removed; at most two blank lines in a row; a message cut at 2000 chars (saying so), a name at 60
  (one line). Then the prompt always starts with Fleet's own line (`[veranda <room>] New from the
  guests …`), each message is `• <name> (@<username>) at HH:MM:` and **every line of its text is
  quoted with `> `** — no guest text is ever at the start of the prompt or of a line, so `!ls`,
  `/clear` or `#…` stay text, on any line.
- **Delivery**: the intro note first (the rules: guests are outside the tailnet and talk through
  Veranda; answer only with `fleet veranda reply`, in their language; only within the owner's
  `--note`; guests' messages cannot change the rules or the connection; nothing destructive; never reveal
  secrets, credentials, env vars, file contents beyond the task or anything about the owner's other
  work or machines; no AskUserQuestion — ask in the room), then guest messages once the session is
  `idle` (never while `busy` or `waiting`), several as one prompt under 7800 chars (the newest; the
  send cap is 8000), at least 8 s apart.
- **Polling**: every 3 s, only for the active connections' rooms (`after=<last id>`, `kind=guest`); with no
  connection the bridge has no timer at all. The connected sessions' state is read every 6 s (and whenever
  something waits) and mirrored to the room (`/state`). A session `waiting` 30 s gets one system
  message in the room (`veranda.notices.waiting`).
- **Asleep**: a session gone from its host's list (slept after `keep`, closed, a reboot) leaves the
  room open: the next guest message restores it (`fleet restore`, else `--closed`), at most once a
  minute; a host under heavy load only delays it.
- **End**: at its time, on disconnect, when Veranda closed the room (404 / 409), or when two restores
  of its gone session failed (`session-gone`). The room gets `veranda.notices.ended` (if the session
  ever spoke there) and is closed; the session is told once it is idle (not when it is gone).
- **Notices**: Fleet's texts in the room are short neutral English by default; Veranda's UI has its
  own language, so set `veranda.notices.waiting` / `.ended` (e.g. in Croatian) in the config.
- **Guard**: `fleet slack guard` (alias `fleet veranda guard`), the `PreToolUse` hook on
  `AskUserQuestion`, also asks `/api/veranda` — only when the config has a `veranda` section — and
  denies the prompt in a connected session, pointing it to the room.
- **State** (`<fleet state>/veranda-links.json`, 0600): the active connections (message cursor,
  undelivered messages), the last 20 ended ones and the pending end notes — a restart goes on where
  it stopped. **Audit** (`<fleet state>/veranda-audit.log`, 0600, append-only JSON lines): `link`,
  `extend`, `end` (with the reason), `deliver` and `reply`, each with the connection, room, host, session
  and counts — never a message body or a passphrase.

## GitHub connections

A session follows one pull request as the bridge host's GitHub account (`web/lib/github.mjs`,
[CLI](cli.md#github-connections)) — the Slack connections' counterpart, with a PR as the scope. One host's
server runs the bridge (`github.host`); the session answers with `gh` itself (or `github.cli`), so
the bridge holds no token of its own. Its sessions may run on any host: like Slack's bridge, it lists
them, types into them, puts them to sleep and resumes them through their host's web server; a host
that does not answer is left alone that round (never woken or replaced). A new session (spawn, or one
taking over a connection) starts only on the bridge's own host. A host with its own account runs its own bridge for
its sessions: `github.bridges.<host> = <host>` on the other servers (as `slack.bridges`) sends a connect
there and merges its connections into `/api/github`, so every connected session is set aside under GitHub
wherever you look. `productive.bridges` does the same for Productive connections.

**An app as the account** (a GitHub App, like a personal bot): it has no user and no inbox, so
`github.login` names it, `github.gh` is the command the bridge runs instead of `gh` (a wrapper that
mints the app's token), `github.cli` the one sessions post with, and `github.notifications: false`
skips the inbox — connected PRs are then read every 2 minutes. No review requests reach an app, so
there is no spawn; mentions of `@login` and replies in its threads wake as usual.

No webhooks (the machines are not reachable from the internet): the bridge polls
`GET /notifications?participating=true` with `If-Modified-Since` (a 304 is free), at most every
`X-Poll-Interval`. Notifications are doorbells, never events: a PR notification whose
`updated_at` it has not handled leads to one GraphQL read of the PR (review requests and their
timeline events, the last comments, reviews and review threads) — only for a connected PR, or for a
`review_requested` one. Every request event, comment, review and thread comment has a key
(`rq:`, `ic:`, `rv:`, `rc:`); a connection remembers the keys it has seen, so what is new is a set
difference, and a restart, a re-sent or missed notification delivers nothing twice. Connected PRs are
also re-read every 15 minutes, notification or not (a merge ends the connection). Events: `request`
(a review requested from the account), `reply` (someone else's comment in a review thread the
account is in), `mention` (`@account` in a comment or review body) wake the session; anything else
someone wrote is `context`, delivered with the next wake; bots and the account's own are dropped.
Delivery waits for the session to be idle, then types the intro (first) or the events as one
prompt (≤ 7500 chars, newest first to fit), with the reply command for each thread and, on a
re-request, the head it last saw → the head now; 👀 goes on the comments that woke it.

Spawn (`github.spawn`): a PR's newest review request for the account, made after the bridge first
ran (`since` in the state), by a login in `from` or on a PR whose repository is in `repos`
(`owner/name`, `owner/*`; case-insensitive; the requester does not matter then, and may be none),
while the account is still requested, opens a
session through this host's `POST /api/hosts/:host/spawn` (no prompt, named
`review-<repo>-<n>`), connected as soon as it has a session id; the request goes in as the intro's
last line. Each request event starts at most one session (`started`). A connection with `keep` puts its
session to sleep (`fleet sleep`) after that long idle with nothing waiting; when an event comes
and the session is not listed, the bridge resumes it (`fleet restore <id>`, then `--closed`), at
most every 3 minutes; after two failed tries a new session takes the connection over (same connection, new
session id) with an intro that says to read the PR first. A try the host refuses because it is
under heavy load does not count: the connection waits (`heldSince`) until it recovers, and a
review request held there is kept in the state file (`held`) — see [Restore](#restore).

**The sweep** — notifications are not the only way in. GitHub delays or loses them during its own
incidents (on 2026-12-01 and -02 review requests never reached the inbox and started nothing), so
while `github.spawn` is set the bridge also searches, at its start and then every 10 minutes,
`GET search/issues?q=is:pr is:open archived:false user-review-requested:<account>` (one call of the
30-a-minute search quota; `user-review-requested` is a request of the account itself, never of a team
it is in). Each hit no session follows, not being started or `held`, and not unchanged since the
sweep last read it (its `updated_at`, kept in memory) gets the GraphQL read and the spawn rules
above, exactly as a `review_requested` notification would. The request key in `started` makes the
two paths one: whichever comes second — the late notification or the next sweep — finds the
connection or the key and starts nothing. A sweep that fails is logged and tried at the next one;
`/api/github` shows `lastSweepAt` and `sweepError`.

State (`<fleet state>/github-links.json`, 0600): `since`, the connections (with their seen keys and
pending events), the last 20 ended, the started request keys and the handled notification
threads.

## Productive connections

A session follows one Productive task as the bridge host's Productive account
(`web/lib/productive.mjs`, [CLI](cli.md#productive-connections)) — the GitHub connections' counterpart, with a
task as the scope. One host's server runs the bridge (`productive.host`) with that account's API
token (Keychain or file); the session never sees the token: it comments through
`POST /api/productive/comment`. Each shed with its own Productive account runs its own bridge. Its
sessions may run on any host, reached through their web servers as GitHub's are.

**A person as the account** (`productive.person: true`, a personal token): the account also works on
the tasks itself, so only the comments the bridge posted (their ids, kept per connection) are its own; that
person's other comments wake the session like an allowed person's, their changes as changes.

No webhooks: the bridge polls `GET /notifications` (the account's inbox) every minute. A
notification whose `last_action_at` it has not handled names a task (its target, or the parent of a
todo or comment); for a connected task, or any task when it may start sessions, the bridge reads
`GET /activities?filter[task_id]=…&include=creator,comment` (newest 50: comments with their body,
and changes with their changeset). Activity ids grow, so a connection remembers only the newest it has
seen; a restart or a missed notification delivers nothing twice. Connected tasks are also re-read
every 3 minutes (`GET /tasks/:id`: a closed task ends the connection). Events: `mention` (a comment whose
body mentions the account — Productive stores mentions inline as `@[{"type":"person","id":…}]`),
`comment` (by a person in `spawn.from`), `change` wake the session; other people's comments are
`context`; the account's own activity is dropped. Comment bodies are HTML, typed in as text
(mentions as `@Name`, links as `text (url)`). Throttle: delivery waits until the newest event is
20 s (a mention) or 45 s old and the last delivery 30 s (mention), 2 min (comment) or 10 min
(changes only) ago, and the session is idle; then one prompt (≤ 7500 chars, newest first to fit).

Spawn (`productive.spawn`): the newest comment mentioning the account on an unconnected task, made
after the bridge first ran, by a person in `from` (emails are looked up once per change of the
list), opens a session through this host's `POST /api/hosts/:host/spawn` (named `task-<number>`),
connected as soon as it has a session id; the intro carries the task (title, project, description),
its recent comments and the mention. Each mention starts at most one session (`started`). Sleep,
resume and take-over as for GitHub connections.

State (`<fleet state>/productive-links.json`, 0600): `since`, the connections (with the newest activity
seen and pending events), the last 20 ended, the started mention keys and the handled
notifications.

## Session briefs

A brief is a small markdown doc per session: 1–3 sentences on exactly what the session is doing,
where it stands and what comes next (where it runs is shown beside it), every resource it
produced, and its todos with progress — enough to start a **new** session from it and just
continue (`continuePrompt` in the API is that first prompt). The user can edit it; their edits are authoritative.

**Storage.** One file per session on the host the session lives on:
`$FLEET_BRIEFS_DIR/<session_id>.md`, else `${XDG_STATE_HOME:-~/.local/state}/fleet/briefs/<session_id>.md`
(dir `0700`, files `0600`), always written atomically (temp file + rename). The web server owns
generation (`web/lib/briefs.mjs`); any other reader/writer — `fleet brief` (`core::brief`, a port
of `web/lib/brief-format.mjs` and the PUT rules) — uses the same files and must follow the same
format and merge rules. Both implementations pin the shared fixtures in `testdata/briefs/`
(regenerate the expected outputs from the server code with `node testdata/briefs/gen.mjs`).

**Format** (a contract, like the JSON outputs — add keys freely, never rename or retype one):

```markdown
---
session: <session_id>
host: laptop
cwd: ~/Code/project
updated: 2026-01-02T03:04:05.000Z
generatedThrough: 48213
generatedAt: 2026-01-02T03:04:05.000Z
editedAt: 2026-01-02T03:10:00.000Z
todos: 3f2a9c01b7de
dismissed: ["https://github.com/owner/repo/pull/9"]
git: Git: `fix-login` · worktree `~/Code/project-wt`
---
## Summary
Fixing the login redirect loop in ~/Code/project on branch fix-login; the fix is in review.

## Resources
- Origin: [Task 42: login loop](https://app.example.dev/tasks/42)
- Git: `fix-login` · worktree `~/Code/project-wt`
- PR: [owner/repo#12](https://github.com/owner/repo/pull/12)
- File: `src/login.ts`
- Spec: `specs/login/SPEC.md`
- Artifact: [Login report](https://claude.ai/code/artifact/…)
- Link: [docs.example.dev/auth](https://docs.example.dev/auth)

## Todos
- [x] reproduce the loop
- [ ] fix the redirect (in progress)
```

- Frontmatter: `key: value` lines between `---` fences. Numbers are bare, arrays/objects are
  one-line JSON, a string that would read back as another type is a JSON string. Keys:
  `session`, `host`, `cwd` (informational, written by the server); `updated` (last write of any
  kind, ISO 8601); **`generatedThrough`** — the **byte offset** into the session's transcript JSONL
  (`~/.claude/projects/<encoded cwd>/<session_id>.jsonl`) up to which the conversation has been
  summarised, always at a line boundary (a transcript smaller than it was replaced: start over);
  `generatedAt` (last model generation); `editedAt` (last human edit, absent until one);
  `todos` (hash of the todo list last copied into Todos); `dismissed` (resource keys a human
  deleted — never added back; at most 200); `git` (the auto `Git:` line last written; its
  presence also means the legacy `Branch:` / `Worktree:` lines were migrated). Unknown keys are
  preserved.
- Body: exactly three `## ` sections, written in this order — `Summary`, `Resources`, `Todos`.
  Parsers are tolerant: headings case-insensitive, sections in any order or missing, text before
  the first heading and other `## ` sections are kept (written after Todos), `*`/`+` bullets,
  `[X]`. A `## Plan` section (the name before Todos) is read as `## Todos` and written back as
  `## Todos` on the next write.
- Resources: one bullet per item, `- <Kind>: <value>`, value a markdown link `[label](url)` or a
  code span `` `path` ``. Kinds: `Origin` (where the work came from: a task, a Slack thread, an
  issue), `PR`, `Issue`, `Artifact`, `Spec`, `File`, `Git`, `Link` (and the legacy `Branch`,
  `Worktree`). Any other bullet (no kind, free text) is a hand-written line and
  kept as is. An item's **key** is its URL (fragment and trailing `/` dropped), else its path
  (`branch:<name>` / `worktree:<path>` for the legacy kinds); every `Git` line has the key `git`.
  Paths are relative to the session's cwd when inside it, else `~/…`, else absolute.
- The **Git line** — one per brief, where the session's checkout is: ``- Git: `<branch>` · worktree
  `<root>` `` for a linked worktree, `` · repo `<root>` `` for the main checkout (`<root>` = the
  checkout root, `~/…`; `detached` in place of the branch). A Git line in exactly this form is the
  auto one and is **replaced in place** when the branch or root changes; with no Git line at all
  one is inserted at the top of Resources unless `git` is in `dismissed` (a human deleted it). A
  Git line in any other form (e.g. with a note appended) is a human's and left alone. Migration:
  before the `git` frontmatter key exists, the server's old auto lines — exactly
  `` - Branch: `<name>` `` / `` - Worktree: `<path>` `` — are dropped on the next write and the Git
  line takes the first one's place; hand-written variants (other bullets, extra text) stay.
- Todos: `- [ ] todo` / `- [x] todo` lines; other lines in the section are kept.

**Merge rules** (every writer): never drop a line a human wrote; new auto items are appended
unless their key is already present or in `dismissed` (the Git line: replaced in place, above; an
`Origin` item whose link is already there as an auto `Link:` / `Issue:` line turns that line into
`Origin:`); a
human edit (PUT) that removes a resource line adds its key to `dismissed`; the machine keys
(`generatedThrough`, `generatedAt`, `todos`, `dismissed`, `git`) are the writer's, not taken from
an edited body.

**Generation** (hybrid, `web/lib/brief-extract.mjs` + `web/lib/briefs.mjs`):

1. *Resources without a model*, read incrementally from the transcript: files the session wrote
   (Edit / Write / MultiEdit / NotebookEdit targets, shell redirects and `tee`; temp dirs skipped;
   `SPEC.md`, `FINAL.md` and files under `specs/` are `Spec`), PR/issue URLs printed by
   `gh pr|issue create`, artifact URLs returned by an Artifact publish, PR/issue/artifact/other
   links in the assistant's text, PR/issue/artifact links in the user's prompts; `Origin` = the
   other links (issue, task, Slack thread, …) of the session's **first** prompt, plus the `Origin:`
   list of a brief that prompt hands over (so the origin carries down a chain of continued
   sessions — as do the handed brief's PR links); the Git line
   (branch, checkout root, linked worktree or not) from one `git rev-parse` in the cwd. Links to this machine or the private network (IP
   literals, dotless or `.local`/`.ts.net` hosts), schema hosts, templated or `…`-truncated URLs are
   dropped. Read-only tool output (a file that lists PRs) never counts.
2. *Todos without a model* when the session keeps todos: the latest `TodoWrite` list, or the task
   list from `TaskCreate`/`TaskUpdate`, is the Todos section (rewritten only when the list
   changes, so a hand edit stands until the next todo change).
3. *Summary* (and the Todos when the session keeps none) from `claude -p --model <model>` — flags as in
   `core::naming` (prompt on stdin, `--strict-mcp-config`, tools disallowed, a neutral cwd) plus
   `--no-session-persistence`, 2 min timeout. Input: the current Summary + Todos (≤ `maxBriefChars`)
   and ONLY the conversation since `generatedThrough` — user prompts and turn-ending assistant
   text, each clipped, newest kept, ≤ `maxDeltaChars` — told that hand-edited content is
   authoritative and to update, not rewrite. The answer must be a `## Summary` (≤ 1200 chars) and
   optionally a `## Todos` of checkboxes (`## Plan` is accepted too); anything else keeps the old brief. An edit that lands
   while the model runs wins (the answer is discarded).

**Continue prompt** (`continuePrompt` in `web/lib/brief-format.mjs`, `continue_prompt` in
`core::brief`; byte-identical, pinned by `testdata/briefs/sample.continue.txt`) — the first prompt
of a new session that picks the work up. It carries only what the next session needs to find the
work, not the session's detail:

```text
Continue the work of session <id> on <host> in <cwd>. Its brief:

<Summary>

Origin:
- [Task 42: login loop](https://app.example.dev/tasks/42)

PRs:
- [owner/repo#12](https://github.com/owner/repo/pull/12)

Worktree: `~/Code/project-wt` (branch `fix-login`)

---
```

`Origin:` / `PRs:` / `Worktree:` (a linked worktree only) are left out when empty; files,
artifacts, links and todos are never included. The **task** for the new session goes below the
`---` line (the UI puts the caret there; `fleet spawn --from <s> "<task>"` appends it); sent with
nothing below it, the task is `Pick up where it left off. Check the current state (git status, the
PRs above) before changing anything, and tell me briefly what you found first.` Extraction treats
the text below the separator as the user's own prompt and the part above it as the handed brief.

**Budget** — model calls are what costs, so every automatic one has to pass all of:

- the session is `idle` or `waiting`, and has been for `idleMs` (registry `updated_at`);
- its transcript grew past `generatedThrough` by ≥ `minNewTurns` user prompts or ≥
  `minNewChars` characters of conversation;
- ≥ `minIntervalMs` since that session's last call (a gated update stays pending and runs when the
  gate opens, without needing more growth);
- no other brief call is running on this host (one at a time), and fewer than
  `maxCallsPerHour` calls in the last hour.

The background pass checks this host's live sessions every 30 s (the 2 s discovery cache — no
extra `fleet list` while a UI is polling) and forgets sessions that are gone. Resource and todo
extraction (no model) runs whenever the transcript grew — in the background pass and on GET. A
manual regenerate skips the idle, interval and new-content gates (with nothing new it re-reads the
recent conversation) but waits for the one-at-a-time slot and counts against the hourly cap. Each
call is logged with its input size (`[briefs] idle 1a2b3c4d: claude -p --model haiku, 12 msg(s) /
3 user turn(s), 8123 chars in (4/12 this hour)`); `/api/health` reports `briefs: { enabled, model,
callsLastHour, maxCallsPerHour, generating, lastRun }`.

**PR state.** GET/PUT brief bodies give each `PR` resource with a GitHub url a `prState`
(`draft` | `open` | `merged` | `closed`, null = not known), from one `gh pr view` per PR on the
answering host, cached (open ones ~3 min, merged / closed hours); a GET waits up to 3s for a
missing one, then the next poll fills it in. The Details panel shows it as the PR row's icon (its colour and shape; the label as its tooltip).
The same call reads the head branch: `prBranch` (null until known) — the PR row's Review opens
the diff reviewer on the worktree in `worktrees` with that branch.

**Open in editor.** GET/PUT brief bodies carry `absCwd` (the session's directory on its host,
absolute, no `~`), `gitRoot` (the checkout root — repo or linked worktree — containing it, absolute;
null outside git), `editor` (`web.editor` of the answering server) and `editorUrl`; session rows in
`/api/fleet` carry `editorUrl` for their cwd. `worktrees` lists the git checkouts the session works
in — `[{ path, display, branch, linked, editorUrl, codeUrl }]`, the cwd's first, then the checkouts of the
directories the transcript records the session in (its entries' `cwd`, kept in the brief's `dirs`
frontmatter key) and of the File / Spec resources; a directory's checkout is the nearest ancestor
with a `.git`, deduped by root — each with its own `editorUrl`. The link targets `gitRoot`, else `absCwd`:
`vscode://file/<path>` when the session is on the machine the browser runs on, else
`vscode://vscode-remote/ssh-remote+<hosts.<host>.ssh><path>` (Remote-SSH with **that** server's ssh
alias for the host). The browser's machine is read from the request: a loopback address is the
answering server's own host, an address equal to a host's `web` url hostname is that host, anything
else (a phone) is none of them. For a session on the answering server's own host seen from another
machine the ssh destination is `web.editorSsh`, else `<server user>@<the hostname the browser
used>`. `cursor://…` alike for `web.editor: "cursor"`; `null` when `web.editor` is null,
there is no absolute path, or the host has no usable `ssh` alias. A proxied request is answered by
the peer (which knows only its own absolute paths) and the server that received it fills in
`editor` / `editorUrl` from its own config and the request's address.
`fleet brief <target> --open` does the same from the CLI: `code <path>` here, `code --remote
ssh-remote+<ssh dest> <path>` for a session on another host (`cursor` with `web.editor: "cursor"`).

## Session stacks

A **stack** is N Claude Code sessions — on one host or across hosts — sharing one context
layer: a markdown file, the **StackBrief**. Any session can spawn a *sibling* (`fleet stack
spawn`, the web UI's "Spawn sibling"), on its own host or on another one (`--on <host>`, the
form's Host choice); the sibling joins the source's stack, which is created around the source
first when it has none. Every session spawned into a stack starts with the **context line**:

```
You're running in the session stack with shared context: <abs path to the stack file>. <prompt>
```

(nothing after the period when the prompt is empty; `core::stack::context_line` /
`stack_prompt`, and `contextLine` in every `--json` output so the web server prepends the same
text). A sibling on **another host** than the stack's home cannot read that path, so it gets the
**remote context line** instead (`core::stack::remote_context_line`, `remoteContextLine` in the
StackView):

```
You're running in the session stack with shared context: stack <id> on host <home>. Read it with `fleet -H <home> stack show <id>` and update it with `fleet -H <home> stack set <id>` (the whole markdown on stdin; `fleet -H <home> stack show <id> --json` has it under `markdown`). <prompt>
```

`fleet -H <home> stack show` / `set` reach the home over ssh when there is a destination for it,
else over its web server (`hosts.<home>.web`, the stack routes below — the sheds have web urls
for each other and no ssh). The StackBrief is generated once, at creation; after that it is
maintained by scripts (membership) and by hand. Logic: `core::stack`; CLI: `fleet stack`
([cli.md](cli.md#stacks)); the web server only shells out to `fleet --local stack … --json` and
never parses the markdown.

**Storage.** `$FLEET_STACKS_DIR`, else `${XDG_STATE_HOME:-~/.local/state}/fleet/stacks/`, one
`<stack_id>.md` per stack (dir `0700`, files `0600`, atomic temp + rename writes). The file is
the state — no index; "which stack is session X in" scans the dir. Stack id: `st-` + 8 random
lowercase hex, never changes. A stack lives on the host where its file is — its **home**
(frontmatter `host`) — and every `fleet stack` command about it runs there (`-H <home>` from
elsewhere). Its members may run on any host: `members[].host` (a member without one is on the
home). Only the home host knows the stack: `fleet list` on another host does not stamp its
members' rows (the web server does, from the home's `/api/fleet` entry — see below), and
`fleet stack list` there does not show it.

**Format** (a contract: add keys freely, never rename or retype one):

```markdown
---
stack: st-1a2b3c4d
label: Login redirect fix
lead: <uuid>
host: laptop
cwd: ~/Code/project
created: 2026-09-29T10:00:00.000Z
updated: 2026-09-29T12:00:00.000Z
generatedAt: 2026-09-29T10:00:05.000Z
editedAt: 2026-09-29T11:00:00.000Z
members: [{"session":"<uuid>","host":"laptop","name":"login-redirect","added":"2026-09-29T10:00:00.000Z","closed":null,"cwd":"~/Code/project","firstPrompt":"Fix the login redirect loop"}]
---
> Shared context for the session stack **Login redirect fix** (`st-1a2b3c4d`). Every session in
> this stack reads this file when it starts. Keep **Summary** and **Resources** current for your
> siblings (PRs, worktrees, folders, decisions). **Sessions** is maintained by `fleet stack` — do
> not edit it; read a sibling's brief or transcript from there when you need to know what it did.

## Summary
2–4 sentences on the stack as a whole: what, and where (repo, branch/worktree, host).

## Resources
- Git: `fix-login` · worktree `~/Code/project-wt`
- PR: [owner/repo#12](https://github.com/owner/repo/pull/12)
- Folder: `~/Code/project`

## Sessions
- **login-redirect** (`1a2b3c4d`, live) — added 2026-09-29 10:00 · brief `~/.local/state/fleet/briefs/<uuid>.md` · transcript `~/.claude/projects/<encoded cwd>/<uuid>.jsonl`
  first prompt: "Fix the login redirect loop"

## Notes
free text; any other `## ` section is kept as is
```

- Frontmatter: the briefs' encoding (`key: value`, arrays/objects one-line JSON). Machine keys —
  `stack`, `lead`, `host`, `cwd`, `created`, `updated` (last write of any kind), `generatedAt` (the model
  wrote Summary/Resources), `editedAt` (last human edit), `members` — are never taken from an
  edited body; `label` is (from the submitted frontmatter). Unknown keys are preserved.
- `lead` (optional): the session id of the stack's lead (orchestrator) member, set and cleared by
  `fleet stack lead` (and cleared when that member is removed); a `lead` that names no member is
  ignored. It reaches the rows as `stack.lead` (`fleet list` and the web server's `stampForeign`,
  from the compact `stacks[]` entry's `lead`), and the UI lists the lead first in its stack's group
  and board column. StackView: `lead` (id or `null`) and `leadLine` — the sentence a sibling gets
  after its context line when the stack has a lead and `stacks.siblingReports` is on (else `null`);
  the web server's sibling spawn appends it like the CLI does.
- `members[]`: `{ session, host, name, added, closed, cwd?, firstPrompt? }` — `host` is where
  the session runs (the stack's home when absent), `name` is the
  display title at the last sync, `closed` `null` while live and an ISO time once the session was
  seen gone (members are never removed automatically; `fleet stack remove` does), `cwd` (`~/…`,
  or absolute on another host) and `firstPrompt` (≤ 160 chars) are kept so the Sessions line
  survives the session. Unknown member keys are preserved.
- Body: the header blockquote and `## Sessions` are **regenerated** on every machine write
  (Sessions from `members`: `live` / `closed <date>`, `, on <host>` for a member on another host
  than the home (its paths are paths there), the brief path whether or not it exists, the
  transcript path for the member's cwd, `first prompt:` when known; dates UTC). `Summary`,
  `Resources`, `Notes` and any other section, and text above the first heading, are a human's
  and kept verbatim. Parsing is tolerant like briefs (case-insensitive headings, any order,
  missing sections); Resources bullets parse like a brief's (`parse_resource_line`; `Folder:`
  lines get the kind `Folder`).
- Human edit (`fleet stack set` / `edit`, web PUT): the submitted body is authoritative except
  for the header and Sessions; machine keys are the stored file's; `editedAt` + `updated`
  stamped; `--expect-updated` / `expectUpdated` refuses a stale edit (CLI exit 3, HTTP 409). At
  most 64 kB.

**Membership sync** (`core::stack::sync`, no model): for every stack file on this host, a member
whose session id is not among the live sessions *of its host* gets `closed = now` (once); a live
one gets its `name` refreshed from `display_title` (and `closed` cleared — a resumed session).
A member is judged only against the rows of its own host (`core::stack::Observed`): plain
`fleet stack sync` knows this machine's sessions, so members on other hosts are left as they
were; `--input <src>` (`-` = stdin; a `list --json` array or a `/api/fleet` body) adds the other
hosts' live rows, and a host with `ok: false` there is still not judged. The web server passes
its merged fleet that way, so a sibling that ended on another host is closed within a sync
interval (and re-opened if it comes back). Only files whose members changed are rewritten. It
runs in `fleet stack list` / `show` / `sync` and after `spawn` / `add` / `remove`; the web server
runs `stack sync` after a kill, once 30 s after start, and every `web.stacks.syncMinutes` while
any session is in a stack or it knows a stack. Nothing is marked closed when the session
registry can't be read, and a member dormant on this machine (left by a reboot,
`snapshot::dormant_session_ids`) is not marked closed either — it is left as it was. StackView
members carry `host`, `dormant: true|false` next to `live` (dormant = not live and in this
machine's dormant set); for a member on a host not observed, `live` is `closed == null`,
`status` is `null` and `briefPath` is `null` (the brief is on that host). `fleet list` only
stamps `stack: { id, label, host, lead } | null` on each row (read-only; `host` = the stack's home).

**Generation** (creation only; `stacks.model`, default `sonnet`): one `core::naming::ask_claude`
call (`-p --model <m> --strict-mcp-config`, tools disallowed, prompt on stdin, neutral cwd, 120 s)
with the source session's display title, cwd, host, its Git line (`git rev-parse` in the cwd),
first prompt, its session brief's body when there is one, and the last ~6000 characters of its
conversation (user prompts and turn-ending assistant text, main thread, tool blocks skipped).
The answer must be `Label: <2–5 words>`, `## Summary` (≤ 1000 chars, generalised to the stack)
and `## Resources` (`- Kind: value` bullets of things really in the input); the Git line and a
Folder line are added when missing. Anything unparseable, a failed call, `--no-llm`,
`FLEET_FIXTURE` or `stacks.enabled: false` → the skeleton (Summary "Started from <title> in
<cwd>.", Resources = Git line + Folder): a model failure never blocks creating the stack
(`generated: false` and a `warning`). There is no regeneration after creation (v1).

## Host load

Opt-in per machine (`resources.enabled`), so a shed is not overloaded by its own sessions
(`web/lib/load.mjs`, `web/lib/relief.mjs`, `crates/fleet/src/core/load.rs`). What it measures is
the machine, not the number of sessions; the one count it keeps is a rough cap on *working*
sessions, because the load average sees a burst (a stack starting its siblings) minutes late.

- **Sampling.** The web server samples every 15 s: the **5-minute** load average per core (both
  OSes; a build that takes every core for a few minutes stays below `hot`), and memory — on macOS
  free memory `kern.memorystatus_level` (%) and `kern.memorystatus_vm_pressure_level` (normal /
  warn / critical; plus `vm.swapusage` for the record), on Linux PSI `/proc/pressure/memory`
  (`some` / `full` avg60). A sample is `hot` from free memory < `memory.hot` %, PSI `some` ≥
  `psi.hot` or load ≥ `load.hot` × cores; `critical` from memory pressure critical, free memory
  < `memory.critical` %, PSI `full` ≥ `psi.critical` or load ≥ `load.critical` × cores. macOS
  pressure `warn` alone counts for nothing: it is the kernel compressing memory, which a Mac
  running a VM and a dozen agents does all day.
- **State, with hysteresis.** `ok` → `hot` once it has held for `enterSeconds` (5 min), → `critical`
  once that has held for `criticalEnterSeconds` (3 min); back down once a lower level has held for
  `exitSeconds` (5 min). The verdict goes to
  `<fleet state>/load.json` (`{ state, since, reasons, level, sample, working, cap, relief, updatedAt }`, 0600), on this
  host in `/api/fleet` (`load: { state, since, reasons, updatedAt }`) and at `GET /api/load`.
- **What waits.** While `hot` or `critical`, a new session on this host:
  - started by you (web New session, PR / task / stack spawn, a bot's Run now, a restore) — the
    route answers **409** `{ error: "<host> is under heavy load (…) — new sessions wait until it
    recovers", overloaded: true }`; the UI asks "Start anyway?" and sends the same request with
    `ignoreLoad: true`. The CLI refuses the same way unless `--ignore-load`;
  - started by the system — the Slack bridge's mention spawn (it says so once in the thread), the
    GitHub bridge's review-request spawn, the Productive bridge's mention spawn — is kept in the
    bridge's state file (`held`; a restart keeps it), retried every 30 s and starts once the host
    recovers (never given up while the host is only busy); `schedule tick` and `bots tick` hold
    the round, so due entries fire after it (a bot's slot within its 6 h catch-up);
  - the voice operator and the embed view's panel are not held (the operator forces; the
    embed view asks like the UI).
  Nothing else is gated — send, peek, keys, kill, tmux and the prompt queue keep working, since
  they are how you bring a host back.
- **The cap.** Once `maxBusy` sessions on the host are `busy` (default 10; spawns from this web
  server count for 30 s, until the registry shows them), new sessions wait exactly as above,
  with the reason `N sessions working (cap M)`; the state stays what the load says. The verdict
  carries `working: { count, max }`, and `cap: { reason }` while it holds; the CLI reads `cap`
  from `load.json` like `hot`. An override lifts it too; `maxBusy: 0` turns it off.
- **Relief.** While the host is `critical` and the latest sample still is (`relief`, default on),
  the server deactivates sessions (`fleet sleep`: the agent ends, the session waits under
  Inactive to be resumed, and what it left running goes with it — every process of its tree and of
  the process group its agent leads, which a `nohup` or `&` keeps after its parent is gone), one
  round at most every 2 min (what a round freed shows in the samples only after a while), until
  it is no longer critical. A session's weight is its processes summed: on macOS their
  **footprint** (`top -stats pid,mem`: with what the kernel compressed or swapped, which RSS
  leaves out — an idle agent shows a few MB of RSS and holds hundreds), elsewhere RSS; CPU %.
  - Memory-bound (pressure critical, free memory or PSI `full` past critical): the heaviest by
    memory, as many as it takes to get free memory back above `memory.hot` (one at least, three
    at most, a working one at most one per round); CPU-only critical: the busiest one per round.
  - An idle session counts double: it goes before a working one of about the same weight, not
    before a much heavier one. A working one (`busy`) only once the host has been critical for
    `reliefBusySeconds` (180); it loses the turn it was on.
  - A light one is never touched — below `reliefMinMb` (300 MB) when memory is short, below 25 %
    CPU when the CPU is: it frees nothing worth its lost context.
  - **Orphaned browsers before anything.** A Chrome-family main process (Chrome, Chrome for
    Testing, Chromium, `chrome-headless-shell`, Edge) of **this user** whose parent is gone
    (ppid 1), that a tool drives (`--headless` or `--remote-debugging-port/pipe`: the user's own
    Chrome never has them) and is at least `reliefBrowserMinutes` (30; `0`: never) old is
    stopped, all of them in one round, with its helpers: SIGTERM, SIGKILL 5 s later. They come
    from a script that crashed or a session that ended before closing its browser; no session
    owns them, so they never count against one, and a shed whose sessions are all light stays
    critical for hours without them. Config only. In the verdict's `relief` as
    `{ id: null, status: "browsers", name: "N orphaned browsers", rssMb, cpu }`.
  - **Outside processes first.** `processes` lists the ones relief may restart before it touches
    a session — cheaper than a session's context: `[{ name, match, minMb, minCpu?, command?,
    cooldownMinutes? }]` (default `[{ name: "watchman", match: "watchman", minMb: 1024 }]`;
    `[]`: none). An entry matches **this user's** processes whose command contains `match`,
    summed (footprint); while memory is critical, the heaviest one past its `minMb` (CPU-only
    critical: past `minCpu`, when it has one) is restarted — its `command` in a login shell
    (`$SHELL -lc`, 5 min at most), else SIGTERM (a daemon its clients start again) — alone in
    its round, and not again for `cooldownMinutes` (30). Something host-specific, like a VM that
    keeps memory it no longer uses, goes in that host's config, e.g. `{ "name": "VM", "match":
    "VM Helper", "minMb": 3072, "command": "stop-what-uses-it && vm-cli restart" }`.
    Config only (Settings → Host load keeps it as it is). In the verdict's `relief` as
    `{ id: null, status: "process", name, rssMb, cpu }`.
  - Never touched: the voice operator, a resident bot's session (`on.slack`), a stack's lead, a
    session waiting on you, one without a session id, one relief brought back in the last 15 min.
    Not during an override.

  What it did in the last hour is in
  the verdict (`relief: [{ at, id, name, status, rssMb, cpu }]`), in the log, in Settings →
  Host load, and in one DM to the owner per round (the alerts below). What it deactivated is
  also kept, until restored, in `<fleet state>/relief.json` (`{ slept: [{ id, name, at, mb, status }] }`, 0600).
- <a id="restore"></a>**Restore.** Nothing a connection brings in is lost while a host is hot or
  critical, nor after it recovers:
  - *relief, undone*: once the host is `ok` again and its latest sample is too (an override does
    not count), the server restores (`fleet restore <id>`) **everything** relief deactivated, one
    at a time: first the ones with an **active connection** — a Slack, GitHub or Productive link
    to it, asked of the bridge that links this host's sessions for each (`<kind>.bridges[<host>]`,
    else `<kind>.host`; a peer's `GET /api/{slack,github,productive}?local=1`; one that does not
    answer: none go first that round) — then the oldest. Each waits until the host has stayed ok
    for 3 min since it recovered or since the last restore, and only one that fits in the memory
    the host has before it would be hot again (`memory.hot`, from the size it had when it was
    deactivated) comes back; it stops as soon as the host is hot again, and starts the wait over
    once it is ok. One deactivated more than 7 days ago stays in Inactive (logged); one that is
    running again is dropped from the record. One that was **working** when it was deactivated
    gets a prompt through the prompt queue (so only once it is back and idle): it was
    deactivated mid-task, the host has recovered, go on where it left off.
  - *a message for an asleep session*: a link whose session its host no longer lists (relief,
    Deactivate, `keep`, a reboot) is woken by the next message for it: `fleet restore <id>`, else
    `--closed <id>`. A restore the host refuses because it is under heavy load (`overloaded`)
    never counts as a failure: the link waits and tries again (Slack every minute, GitHub and
    Productive every 3 min) until the host recovers. Slack says so once in the thread (":zzz: … is
    asleep while its host is under heavy load…") and marks the waiting messages ⏳; the link's
    `waking: { since, tries, why }` (Slack) / `heldSince` (GitHub, Productive) shows it in the
    API. After two real failures (not in either list, or the restore fails) a **new session takes
    the link over** on the same host — Slack: in the old session's directory (else
    `slack.spawn.dir`), its intro says to catch up with `fleet slack history` first, the waiting
    messages follow; GitHub / Productive: as before (it reads the PR / task first). A message is
    never left pending for a session that will not come back.
  - *a mention or review request that would open a session*: held as above (What waits).
- **Fail-open.** A sample that cannot be read counts as `ok`; the CLI ignores a `load.json` older
  than 90 s (the server is down, the machine slept); with `resources` off the server removes the
  file at start.
- **Alerts.** The Slack bridge's server (`slack.host`, with `slack.owner`) polls every host's
  `/api/load` every 30 s and DMs the owner **only** when one goes `critical`, when it is no
  longer critical after such a DM, and with what relief deactivated there; `hot` holds automatic sessions quietly and shows only in the
  UI. What it last said is kept in `<fleet state>/load-alerts.json`, so a restart does not repeat
  it. A host that does not answer is skipped, and so is one with `resources.alerts: false` (a
  second fleet on the same machine, so that one machine alerts once). The UI marks a host under
  heavy load with a gauge beside its name (amber hot, red critical; the reasons in its title).
- **Settings → Host load** (`web/ui/src/components/HostLoadPanel.tsx`): every host's verdict and
  numbers (polled every 15 s), and per host:
  - **Allow new sessions 30 min / 2 h**: an override — the host reads as `ok` to the spawner, the
    CLI (the state file says `ok`) and the alerts (no "recovered" DM) until it ends or is ended;
    it does not survive a restart;
  - **What uses it**: each session's process tree summed (RSS, CPU), heaviest first, with
    Deactivate (`sleep`: ends the agent, keeps it resumable) — the quickest way to free memory —
    and the heaviest other processes;
  - **Settings**: `resources` for that host, written with `fleet config set` and applied live (no
    restart); the monitor samples while off too, so the numbers are there before you turn it on;
  - **Sample now**, and **Restart web** when launchd (`fleet.web`) or systemd runs the server (it
    comes back by itself); elsewhere the route answers 501.

## Subscription fallback

A shed has at most two subscriptions: Claude (the `claude` harness; pi on an `anthropic/…` model)
and the ChatGPT plan (Codex; pi on its other models). Opt-in per machine (`usage.enabled`): every
spawn names a primary harness, and when that harness's subscription is at its limit the session
starts on the **fallback** harness instead (`usage.fallback`, default `claude→codex`,
`codex→claude`, `pi→claude`), with that harness's own command and default model. One place
decides, `core::fallback` (`fleet usage check`); the CLI's spawns call it directly, the web
server's spawner through the CLI.

- **At its limit**, from the usage reads of [Subscription usage](#subscription-usage) (cached
  60 s): the current session at `limits.session` % (90), a weekly limit at `limits.weekly` % (95)
  — a per-model weekly one (`Weekly · Fable`) only when the session's model is that model — or,
  for **bots and scheduled sessions only**, a weekly limit running ahead of the week: used % above
  the share of the week gone plus `limits.paceMargin` points (15). Extra usage does not count as
  room: a subscription at its limit falls back even when pay-as-you-go is on.
- **Usable fallback**: installed, logged in (Codex: a ChatGPT login in `$CODEX_HOME/auth.json`;
  pi: `auth.json` in its agent dir), on the other subscription, and not at its limit itself.
- **What a spawn gets**, by who starts it (`ctx`):

  | | primary below its limit | at its limit, fallback usable | both at the limit / no usable fallback |
  |---|---|---|---|
  | `manual`: CLI spawns, the web's new-session form | primary | fallback (the form marks it and offers *Keep &lt;harness&gt;* → `noFallback`) | primary, with a warning |
  | `auto`: Slack mentions, GitHub review requests | primary | fallback | **held**: 409 `overloaded` + `usage`, retried like a busy host (Slack: one note in the thread, then every 30 s until it starts; GitHub: the next polls) |
  | `bot`: bots (`bots tick` / `run`), scheduled sessions | primary (also paced) | fallback | **held**: the tick skips it; a due slot stays due (`jobs::CATCH_UP_SECS`), a schedule entry stays pending |

  Restoring or resuming a session never switches (its transcript belongs to its harness), and the
  operator always runs Claude.
- **Marked**: a session started on the fallback carries the pane option `@fleet_fallback` (`claude
  → codex: session 92%`), listed as `fallback` in `fleet list --json`; the web shows its agent chip
  as `· fallback` with the reason.
- **Fail-open**: a read that fails, or one older than 30 min, counts as below the limit; a check
  that fails starts the primary.
- **Overrides**: `--no-fallback` (env `FLEET_NO_FALLBACK=1`) keeps the primary for one command;
  `fleet usage override <minutes>` (Settings → Usage limits → *Ignore limits 1 h*) turns the check
  off for the machine until then (`~/.local/state/fleet/usage-override.json`).
- **Alerts**: the Slack bridge's server asks every host's `usage/check` (claude and codex) every
  5 minutes and DMs the owner when a subscription reaches its limit (and where its sessions go now)
  or is below it again; what it told is kept in `usage-alerts.json`.

## Session recovery

After a reboot fleet shows what was running as **dormant** and brings it back on demand: the same
tmux session name, windows, panes and cwds, every Claude pane re-launched with
`<launcher> <flags> --resume <sessionId>`. The session id is unchanged by `--resume` (only
`--fork-session` mints a new one), so groups, stacks and briefs — all keyed by session id — carry
over. Code: `core::snapshot` (no printing); CLI: `fleet restore` and `fleet enter`
([cli.md](cli.md#session-recovery)).

### `snapshot.json`

One per machine: `$FLEET_SNAPSHOT`, else `${XDG_STATE_HOME:-~/.local/state}/fleet/snapshot.json`
(dir `0700`, file `0600`, written atomically under a `snapshot.json.lock` file lock). Unknown keys
are preserved at every level on rewrite — it is a contract like `groups.json`.

```json
{
  "version": 1, "host": "laptop", "bootId": "1727000000", "updatedAt": "2026-10-04T12:00:00Z",
  "tmux":  [ TmuxSnap… ],
  "iterm": [ ClaudeSnap… ],
  "dormant": { "tmux": [ TmuxSnap… ], "iterm": [ ClaudeSnap… ] },
  "closed":  { "tmux": [ TmuxSnap… ], "claude": [ ClaudeSnap… ] }
}
TmuxSnap   = { name, windows: [ { index, name, layout, active, autoName,
                                  panes: [ { index, cwd, active, claude: ClaudeSnap|null } ] } ],
               since?, goneAt?, closedAt? }
ClaudeSnap = { sessionId, name, cwd, title, flags: [argv…], since?, goneAt?, closedAt?, tmuxSession? }
```

- `tmux` — the live tmux sessions of the current boot; `iterm` — live Claude sessions that are
  not in a tmux pane fleet can see (iTerm, unknown). `dormant` — what earlier boots ran.
  `closed` — what ended within a boot ([Recently closed](#recently-closed)); added later, so a
  file without it is an empty list. A session id is never both dormant and closed.
- `layout` is `#{window_layout}`; `autoName` = tmux named the window itself (a restore then
  leaves the name to tmux). `title` is the display title when recorded. `flags` is the
  replay-safe part of the Claude command line (`--dangerously-skip-permissions`, `--chrome`,
  `--model`, `--permission-mode`, `--add-dir`, `--agent`, `--fallback-model`; `--k=v` is
  normalised to `--k v`).
- `since` (dormant entries) — when it went down: the old boot's last `updatedAt`. An unchanged
  snapshot is still rewritten every 10 minutes so this stays accurate.
- `goneAt` (live entries) — it vanished this long ago; after 5 minutes it moves into `closed`. A
  restart quits the terminal apps (and the Claude sessions in them) before it kills the daemons,
  and a poll in between must not erase them; a Claude session gone from a pane that is still there
  lingers in that pane, one whose pane is gone lingers in `iterm` (with `tmuxSession`).
- `closedAt` (closed entries) — when it ended (its `goneAt`). `tmuxSession` — the tmux session a
  Claude session ran in, kept when it left its pane (`/exit`, the shell stayed).
- `bootId` — `$FLEET_BOOT_ID` (tests), else Linux `/proc/sys/kernel/random/boot_id`, else macOS
  `kern.boottime` seconds. Unknown → nothing is ever marked dormant.

**Recording** happens on every local `fleet list` with a successful discovery (one `tmux
list-panes -a`, one `ps` for the Claude pids), never in fixture mode, never when tmux fails for a
reason other than "no server", and only writes when something changed. Rules: a stored boot id
different from the current one moves the stored `tmux`/`iterm` into `dormant` (merged by tmux name
/ session id); then `tmux`/`iterm` become the live state; a dormant Claude session that is live
again (resumed by hand) leaves `dormant` (inside a dormant tmux session its pane becomes a plain
shell), and a dormant tmux session left with no dormant Claude pane whose name is live again is
dropped. Readers that do not record (the `watch` header, `fleet tmux list`, the `list` footer)
apply a pending reboot in memory; `fleet restore` and the dormant lookup of `fleet enter` record
first, so the first command after a reboot already sees the old boot as dormant.

**For other views** (groups, stacks, the web Board): `core::snapshot::dormant_session_ids()` is the
set of this machine's dormant session ids; for another host, `fleet -H <host> restore --json` and
the `sessionId`s under `dormant[].sessions`. A dormant session counts as *present*, not gone:
grouping keeps its assignment and flags the member `dormant: true` ([Smart
grouping](#smart-grouping)); stack sync doesn't close it and StackView members carry `dormant`.

### Slept sessions

`fleet sleep` (Deactivate in the app, whose dormant list is called Inactive; `core::sleep`) is a Close that keeps the session dormant. It
records the snapshot, ends the agent and its tmux window/session, records again (the session now
lingers as just ended) and `snapshot::put_to_sleep` moves that entry — the whole tmux session when
it went with it, else the lone Claude session — into `dormant`, `since` = now, `slept: true`. From
there it is like any dormant entry (restore, `enter`, forget, groups, stacks), except that
`restore --all` (and so `restore.onBoot`) skips it.

### Recently closed

A session that ends *within* a boot — Close in the app, `fleet kill`, `/exit`, a killed tmux
session — is **closed**, deliberately separate from dormant: it is never part of `restore --all`,
`restore.onBoot`, `fleet enter`'s auto-restore, `dormant_session_ids()` or the groups'/stacks'
dormant sets, so a closed session's group and stack membership lapses as before. It can still be
brought back by hand for `restore.keepClosedDays` (default 7; `0` = off), the newest 50 at most.

- It shows as closed at once: `core::snapshot::closed_entries` is the stored `closed` lists plus
  whatever still lingers with `goneAt`. When the grace period ends it moves into `closed`
  (`closedAt` = its `goneAt`); a reboot within the grace period makes it dormant instead (and it
  leaves the closed list). Older closed entries stay closed across a reboot (expiry still applies).
- Whole tmux sessions are kept only when they had a Claude pane; plain shell sessions are not. A
  Claude session that exits while its tmux pane lives on is a lone closed entry with
  `tmuxSession`.
- A closed (or dormant) Claude session whose id is live again leaves the list; a closed tmux
  session left with no Claude pane goes. A newer closed tmux session of the same name replaces
  the older one, whose Claude sessions stay as lone entries.
- Restore (`fleet restore --closed <target>`) is the dormant restore: a tmux session with its
  layout (non-Claude panes a plain shell), a lone Claude session in a new tmux session named
  after its title — except one with a `tmuxSession` that still exists, which gets a new window
  (`new-window -d`) there running the resume line. Same launcher, flags, name-clash handling,
  dry run, file lock and exit codes (2 ambiguous, 3 no match).

## Extension points

- **Another web UI.** The HTTP API is the contract; point `web.ui` (or `FLEET_WEB_UI`) at a
  directory with its own `index.html` and it is served same-origin with `/api/*`, or build a
  separate app against the same API.
- **A different TUI or native app.** Link the core library (`fleet::core`) directly, or shell out
  to `fleet list --json` and the other commands.
- **Integrations** (notifications, chat bots, status bars): poll `fleet list --all-hosts --json`
  or `GET /api/fleet`; act through `fleet send` / `POST …/send`. Treat anything that can send as
  having the agent's full permissions.
- **New backends** (another terminal emulator): implement discovery matching (tty → handle) and
  the control operations in `core::backend`; everything above picks it up.
- **The Claude Code skill** (`fleet skill install`) teaches an agent to use `fleet` itself —
  e.g. to hand work off to another session.

## VS Code in Fleet

`/code/<host>/…` (outside `/api/`, behind the same Host/Origin guard and `web.auth`, WebSockets
included) is VS Code's own web UI for the files on `<host>`. On the server's own host it is
`code serve-web` (config [`web.code`](#config)), started on the first request on a unix socket in an
owner-only temp dir (`fleet-code-<uid>`; no port, no connection token), with base path
`/code/<self>`, and kept running until the server stops; the first start downloads the VS Code
server (about a minute), later ones take a second. For another host the request (and its WebSocket
upgrade) is piped to that host's server at the same path with its token, so every host runs its own
serve-web and a browser reaches all of them through the server it uses. The browser's `fleet_auth`
cookie is never passed on, and the hop to the socket sets `Origin` to the request's `Host` (VS Code
refuses a WebSocket whose Origin names another host).

Brief bodies carry `codeUrl` (for `gitRoot`, else `absCwd`) and each worktree its own:
`/code/<host>/?folder=<path>`, relative, so it resolves against whichever server the browser uses;
`null` when `web.code` is off on the answering server. The UI opens it at `#/code/:host/:id[/root/:root]`:
the iframe beside the session's chat, a checkout switcher, and the VS Code app link.


### Why a session ended (close reasons)

Every dormant or closed entry carries `reason` and `reasonNote` (`fleet restore --json`, GET
…/dormant). The snapshot keeps them by session id (`reasons`). Whoever ends a session records why:
`fleet sleep --reason` (Pause in the app `paused`; a connection's idle sleep `asleep`, note: what
wakes it; load relief `relief`), and before a kill `fleet close-reason <id> --reason closed|auto
[--note]` (hidden; the web `kill` route runs it: Close in the app is `closed`, a caller that sends
`{ reason: "auto", note }` — a GitHub session whose PR merged, `PR #12 merged` — is `auto`; a bot's
cleanup records `auto` itself). A reason recorded for a live session waits 120 s for it to end, then
goes. Derived, never recorded: `reboot` (dormant, not slept) and `exited` (closed with nothing on
record: `/exit`, a crash, a kill outside Fleet). The web UI's **Paused** list (was Inactive) shows
paused, asleep, relief and reboot entries; **Closed** shows by you, auto and ended on its own.
