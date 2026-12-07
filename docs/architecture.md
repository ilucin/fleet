# Architecture

A short map of how Fleet is put together. **How it behaves** — every rule, config key, command,
route, status code and JSON field — is specified in [`plain/`](../plain/README.md) (PlainLang
specs, one module per subsystem); where this page or any other doc disagrees with a spec, the spec
wins. The command reference for users is [cli.md](cli.md).

## The parts

```
                ┌────────────────────────── crates/fleet ──────────────────────────┐
                │  core (library, no printing)                                     │
                │   discovery ── Claude/Codex/pi registries + ps + tmux/iTerm      │
                │   backend   ── peek / send / keys / focus / spawn (tmux, iTerm)  │
                │   naming    ── generated titles + cache                          │
                │   tmux, config, hosts, brief, stack, snapshot, bots, repos, prs, │
                │   tasks, usage, fallback, load, spec_map …                       │
                ├──────────────────────────────────────────────────────────────────┤
                │  cli (clap + text/JSON rendering)      tui (ratatui `watch`)     │
                └──────────────────────────────────────────────────────────────────┘
                              ▲ `fleet … --json` (child processes)
                ┌─────────────┴──────────── web/ ──────────────────────────────────┐
                │  server.mjs + lib/ (Node ≥ 22, node: built-ins only, no build)   │
                │   HTTP API, background loops (naming, briefs, grouping, stacks,  │
                │   bridges, load…), static UI                                     │
                │  ui/ (React PWA, Vite → ui/dist)   arch-viewer/ (map page)       │
                └──────────────────────────────────────────────────────────────────┘
                     ▲ HTTP (same origin)                ▲ HTTP
             browser / Fleet.app (Tauri)          iOS app (ios/)
```

- **Core library** (`crates/fleet/src/core`) — all the logic: finding sessions, driving their
  terminals, titles, tmux sessions, the config file, host dispatch, briefs, stacks, recovery,
  bots, repos, pull requests, Productive tasks, usage. Pure logic plus thin process wrappers; it
  never prints.
- **CLI and TUI** (`crates/fleet/src/cli`, `crates/fleet/src/tui`) — argument parsing, text and
  JSON rendering, and the `watch` dashboard. Neither holds discovery or backend logic; they are
  views on the core. `SKILL.md` is the Claude Code skill `fleet skill install` puts in place.
- **Web server** (`web/server.mjs`, `web/lib/`) — every host runs the same server. It serves its
  own host's sessions, merges in its peers for the whole-fleet view, runs the background loops
  (auto-naming, briefs, grouping, stack sync, the Slack/GitHub/Productive/Productive chat bridges, the inbox, host
  load) and serves the static UI. `server.mjs` only wires config → dependencies → API → HTTP server;
  `lib/api.mjs` handles `/api/*` with no UI knowledge, `lib/app.mjs` serves everything else.
  Optional features (operator, memos and meetings, dictation, brain, beads, focus, VS Code, inbox,
  lanes, architectures, session stacks, Slack, GitHub) register in `lib/features.mjs`.
- **React UI** (`web/ui/`) — the PWA: React + Tailwind + shadcn/ui, built with Vite to
  `web/ui/dist`, which is all that gets served and installed. It talks only to the HTTP API. See
  [web/ui/README.md](../web/ui/README.md).
- **Desktop shell** (`crates/fleet-desktop`) — `Fleet.app`, a Tauri 2 window around this machine's
  web server; it never ships its own UI. See [desktop.md](desktop.md).
- **iOS app** (`ios/`) — a native client of one web server's HTTP API. See
  [ios/README.md](../ios/README.md).
- **Architecture viewer** (`web/arch-viewer/`) — a dependency-free page that draws an architecture
  model JSON ([architecture-model.md](architecture-model.md)). It is a copy synced from its own
  repository by `scripts/sync-arch-viewer.sh` (`SOURCE` names the commit); change it there.

## How they talk

```
phone ──http──▶ workstation:7777 (self=workstation) ──http──▶ laptop:7777 (?local=1)
           or ▶ laptop:7777      (self=laptop)      ──http──▶ workstation:7777 (?local=1)
CLI on laptop ──ssh──▶ workstation: fleet --local <same args>
```

- **CLI ↔ agents.** The core finds sessions in Claude Code's per-process registry (and Codex and pi
  processes), maps each pid to its terminal through `ps`, tmux and iTerm, and drives it there:
  tmux commands, or AppleScript through `osascript` for iTerm (values passed as argv, never
  interpolated). Titles and briefs come from `claude -p` calls. Nothing talks to Claude Code
  through a private API; what it does not recognise in its files it leaves alone.
- **CLI ↔ other hosts.** Every command has a target host. Another host means
  `ssh <host> fleet --local <same args>`; `--local` stops the remote from hopping again, so there
  are no chains — a host only dispatches to hosts in its own config. ssh is the CLI's only auth.
- **Web server ↔ CLI.** The server shells out to the `fleet` binary for discovery
  (`fleet list --json`) and for everything the CLI owns (naming, grouping, stacks, recovery, usage,
  bots, repos, prs, tasks, config writes); `lib/fleet-cli.mjs` is the one place that runs it.
  Only peek/send/keys/kill drive tmux and iTerm directly, because the server needs untruncated,
  header-free output and already has the handle from the list row.
- **Web server ↔ peers.** A request for another host is proxied once to that host's server with
  `?local=1`; a `?local=1` request is never proxied again, so there are no loops and any host's URL
  shows the whole fleet. Peers are the config's hosts with a `web` URL. A host that cannot reach a
  peer directly can go through another host's relay.
- **Singletons.** Fleet-wide jobs run on one named host and the others proxy to it: grouping
  (`grouping.host`), the inbox (`inbox.host`), and each bridge (`slack.host`, `github.host`,
  `productive.host`, with per-host `bridges`; `productiveChat.host`).
- **UI ↔ server.** JSON over HTTP, same origin, polled; hash routing, so only `/` is ever loaded.
  The desktop app and the iOS app are clients of the same API.

## Where state lives

- **Config** — one JSON file per machine: `$FLEET_CONFIG`, else
  `${XDG_CONFIG_HOME:-~/.config}/fleet/config.json`. The CLI owns it (`fleet init`,
  `fleet config set`); the web server only reads it (and writes through `fleet config set`).
  Real hosts, addresses and paths live only there, never in the repo.
- **Claude Code's own files** — `~/.claude/sessions/<pid>.json` (the live registry) and
  `~/.claude/projects/…/<session-id>.jsonl` (transcripts) are read, never written. Fleet's name
  cache is `~/.claude/fleet-names.json`.
- **Fleet's state** — under `${XDG_STATE_HOME:-~/.local/state}/fleet/`: briefs, stacks, the
  recovery snapshot, groups, review threads, PR notes, spec-map layers, the prompt queue, usage and
  load marks, bot runs, schedules. Kept per machine; a session's state lives on its host.
- **Data** — under `~/.local/share/fleet/`: uploads, memos, voice takes.
- **Caches** — `fleet prs`, `fleet tasks`, `fleet usage` and the server's discovery list cache
  their answers briefly; a cache is never the source of truth.

The exact paths and file formats are in the owning spec (see the map below).

## Design principles

These are decisions, not behaviour; they hold for every change.

- **Logic lives in core.** The CLI, the TUI, the web server and any future UI are views on it. A
  new front-end links `fleet::core` or shells out to `fleet … --json`; it never re-implements
  discovery or the backends.
- **The web server stays dependency-free and build-free.** `node:` built-ins only, no npm
  packages, no transpile step, so a host runs it from a checkout. npm lives only in `web/ui/`,
  whose built output is what gets served.
- **I/O is injected.** `createApi(deps)` and `createHttpServer({ handleApi, uiDir })` take every
  side effect as a dependency, so the tests (and another server) mount the API with fakes.
- **The config is shared and CLI-owned.** One file, one writer. Rewrites go through the raw JSON
  and keep unknown keys; a missing config still works as a single local host.
- **JSON contracts are stable APIs.** Every `--json` output, the config shape, the web HTTP API and
  the architecture model JSON: adding a field is fine, renaming, removing or retyping one is a
  breaking change (bump the version). The HTTP API is the stable part; the UI on top is
  replaceable (`web.ui` serves another one same-origin).
- **Typing into an agent is never a guess.** Anything that types into a live session refuses an
  ambiguous target and lists the candidates.
- **Text from outside is untrusted.** Messages that bridges type into sessions (Slack, GitHub,
  Productive) are cleaned (a pasted terminal escape could end the paste and type the rest as keys)
  and wrapped as untrusted; anything that can send has the agent's full permissions. Fleet itself
  enforces who may reach a session and where it may post; what the agent does with the words is
  the model's judgement.
- **Bridges poll; notifications are doorbells.** The machines are not reachable from the
  internet, so there are no webhooks: a bridge polls, treats a notification only as a hint to look,
  and sweeps for what notifications miss. A connection outlives its session: an idle session is put
  to sleep and woken when someone writes.
- **Recovery is never blocked.** Load and usage holds stop new sessions; peek, send and kill always
  work, because they are how a person rescues a busy host. A load sample that cannot be read counts
  as ok.
- **Fleet draws, it does not model.** Architecture maps and spec maps come from each project's own
  tools (an architecture's `map`/`diff` commands, the repo's `.plain` files); Fleet runs them and
  shows the result.
- **The network is not the only boundary.** The server checks Host and Origin on every request
  (DNS rebinding, cross-site requests) and can require a token (`web.auth`) on hosts other people
  log in to; file-serving routes are sandboxed.
- **The server runs like a logged-in user.** A plain background launchd agent makes every `ps`
  slow (discovery runs one per session) and lacks the user's `PATH`, Keychain and the Automation
  permission `osascript` needs for iTerm. So `fleet web install-service` writes an *interactive*
  agent with a full `PATH`, and the server is also the scheduler for `claude -p` calls (naming,
  briefs): it is often the one place a logged-in Keychain is reachable, where a plain ssh shell is
  not.
- **Slow things are cached, not awaited.** The whole-fleet view is a warm snapshot served
  stale-while-revalidate (`fleet list` costs a `ps` per session); a fleet-wide singleton or a peer
  that is down degrades its own panel, never the page.

## Extension points

- **Another web UI** — point `web.ui` (or `FLEET_WEB_UI`) at a directory with its own
  `index.html`, served same-origin with `/api/*`; or build a separate client against the API.
- **Another TUI or native app** — link `fleet::core`, or shell out to `fleet list --json` and the
  other commands.
- **Integrations** (notifications, bots, status bars) — poll `fleet list --all-hosts --json` or
  `GET /api/fleet`, act through `fleet send` / `POST …/send`.
- **New terminal backends** — implement tty → handle matching and the control operations in
  `core::backend`; everything above picks it up.
- **New optional web features** — register in `web/lib/features.mjs` (a switch, what it needs on a
  host, its Settings entry).

## Area → spec

All modules are under `plain/internal/` and import `fleet.plain` (shared concepts). The module
table with spec counts is in [plain/README.md](../plain/README.md).

| Area | Module |
| --- | --- |
| Config file, `fleet init` / `config` / `install` / `doctor` | `core/config` |
| Finding sessions, titles, context use, `fleet list` and its JSON | `core/discovery` |
| peek, send, keys, rename, handoff, kill, `watch` | `core/session-control` |
| `fleet tmux …` | `core/tmux` |
| ssh dispatch, `fleet exec`/`ssh`, web peers, proxying, shared hosts, relay | `core/hosts` |
| Starting sessions (CLI and web), harnesses, models, `spawnDirs` | `core/spawn` |
| `fleet done`, `ask-done`, `snooze`, `read` (unread marks) | `core/lifecycle` |
| Prompt queue | `core/queue` |
| Session recovery, sleep, recently closed, `fleet restore` | `core/recovery` |
| Session briefs | `core/briefs` |
| Session stacks | `core/stacks` |
| Smart grouping, the Board | `core/grouping` |
| Bots (jobs) | `core/bots` |
| Scheduled sessions | `core/schedule` |
| `fleet repos` | `core/repos` |
| `fleet prs`, the Pull requests screen | `core/prs` |
| `fleet tasks`, the Tasks screen | `core/productive-tasks` |
| Subscription usage and fallback | `core/usage` |
| Host load, cap and relief | `core/host-load` |
| GitHub App identities | `core/github-identities` |
| Slack connections, rules shared by every connection (bridges, sleep/wake) | `core/slack-connections` |
| GitHub connections | `core/github-connections` |
| Productive connections | `core/productive-connections` |
| Productive chat connections (an external agent runtime) | `core/productive-chat-connections` |
| Veranda connections | `core/veranda-connections` |
| Diff reviewer, PR review notes | `core/diff-review` |
| Spec map | `core/spec-map` |
| Architecture maps, talking to a local agent | `core/architecture-maps` |
| Session chat: transcripts, uploads, file links, autocomplete, editor links | `core/web-chat` |
| HTTP API rules: errors, health, settings, `/api/fleet` snapshot, static UI, `fleet web` | `core/web-api` |
| Listen addresses, Host/Origin guard, token auth, file sandbox | `core/web-access` |
| Embed view (`#/embed`, sessions labelled `embed`) | `core/embed` |
| Optional-feature registry, Settings' feature pages | `features/features` |
| Voice operator, voice mode, `/api/speak` | `features/operator` |
| Dictation, `/api/transcribe` | `features/dictation` |
| Meetings (voice memos) | `features/memos`, `features/meetings` |
| Inbox | `features/inbox` |
| Brain explorer | `features/brain` |
| Beads | `features/beads` |
| Focus mode | `features/focus` |
| VS Code in Fleet | `features/code` |
| Desktop app (Fleet.app, Fin.app, Brain.app), `bundle.sh` | `clients/desktop` |
| iOS app: setup, connection, routes it calls, build scripts | `clients/ios` |
| iOS app: session list, Paused / Closed and Peek, chat, details sheet | `clients/ios-ui` |
| iOS app: composer, voice, New session | `clients/ios-input` |
| iOS app: meetings (segmented recorder, Ask turn) | `clients/ios-meetings` |
| Web UI shell: routes, layouts, session list, top bar, palette, shortcuts, Settings | `core/web-shell` |
| Web UI session screen | `core/web-session` |
| `fleet watch` (TUI) | `core/tui` |
| `fleet skill`, `scripts/deploy.sh`, dev script, feature guide, arch-viewer sync | `core/install` |
