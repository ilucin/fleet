# Fleet's plain specs

[PlainLang](https://plainlang.org/docs/) specs of how Fleet works **today**, written from the code,
`docs/` and the tests. They fix the decisions behind each behaviour so that a change, or a port of
a change to another copy of Fleet, can be checked against them: a port must not break a spec.

They describe; they do not drive the code. Nothing is rendered from them, and no test names a
spec id yet.

## Layout

```
plain/
  README.md            this file
  plain.config.json    what the plain tooling skips (the architecture fragment)
  internal/
    fleet.plain        import module: shared concepts, stack, test rules
    core/<module>.plain     the core: sessions, hosts, spawn, bridges, web server…
    features/<module>.plain the optional features of web/lib/features.mjs
    clients/<module>.plain  the native clients of the web server (the iOS app, the desktop app)
  architecture/        the repo's architecture fragment (its own grammar, not PlainLang)
```

Every module imports `internal/fleet`. A module that needs another module's concepts `requires`
it and uses only what that module lists in `exported_concepts`.

## Conventions

- One module per subsystem; its `key:` (frontmatter) is short, unique and never changes.
- Spec ids: `§<key>.<slug>`, written as `> spec: §<key>.<slug>` on the line above the functional
  spec. The slug says what the clause decides, in kebab case. An id never changes once used and is
  never reused.
- Behaviour that only one surface has (CLI, web UI) names the surface: `fleet list --json`,
  `GET /api/fleet`, the session list in the :WebUi:.
- Exact names stay exact: commands, flags, config keys, routes, file paths, status codes and
  messages are quoted in backticks as the code has them.
- The specs state what the code does. Where a doc disagrees with a spec, the spec wins and the
  doc is fixed.

## Build contract

- Spec ids: `§<key>.<slug>` (above); a test title or a commit subject names the id first.
- Test command for one id: none yet (no test names a spec id).
- Unit tests for the code touched: `cargo test`; `cd web && node --test tests/`; `cd web/ui && npm test`.
- Per-id static checks: `cargo clippy --all-targets -- -D warnings`; `cd web/ui && npm run lint`.
- End-of-range checks: the unit tests above and the spec validation below.
- Spec validation: from `plain/`, `plain-parser check <module>.plain --template-dir .` for each
  module under `internal/core/`, `internal/features/` and `internal/clients/` (plain-parser below 0.2).
  `internal/fleet` is an import module, so its "does not have any functionality" message is
  expected.
- Size bound: upstream's complexity limit.
- Not counted in the size: the specs themselves, `docs/`.
- Approved commit: the commit that last changed the module.
- Port docs: none.
- Tests go in: `crates/fleet/tests/` and the `#[cfg(test)]` modules (Rust), `web/tests/` (web
  server), `web/ui/src/**/*.test.*` (web UI).
- API source: the specs themselves (each module states its routes, JSON shapes and config keys);
  `docs/architecture.md` is only the overview, with the area → module map.

## Modules

| Module | Key | Specs | What it covers |
| --- | --- | --- | --- |
| `internal/fleet` | – | – | shared concepts, stack and test rules |
| `internal/clients/desktop` | `desk` | 32 | The desktop app: Fleet.app (a Tauri 2 shell around a web server's UI) and its profile apps Fin.app and Brain.app. Which server it opens, the start page and starting a server, failover, windows, menu, links, `fleet://` links, the overlay chrome and its one IPC grant, profiles, and `bundle.sh`. |
| `internal/clients/ios` | `ios` | 22 | The iOS app's shell: connecting and signing in to one web server, Settings and Appearance, list polling (and what runs in the background for voice mode), toasts, its HTTP client with every route it calls, and the run, test, device and TestFlight scripts. |
| `internal/clients/ios-input` | `iosin` | 29 | What the iOS app sends: the chat composer with attachments, voice takes and transcription, voice mode with its queue of replies read in order, the banner and local notification of a voice-mode session that replied elsewhere, and the New session form with Hand off and Sibling. |
| `internal/clients/ios-live` | `iosliv` | 7 | Live voice in the iOS app: the web's Live voice recorded on the phone in segments of the chosen chunk length, its bar in the chat and its row in the session list, Hold/Answer, the mic switch, reading replies aloud with the mic on, X, and the Debug audio feed. |
| `internal/clients/ios-meetings` | `iosmeet` | 8 | Meetings in the iOS app: a meeting recorded on the phone in segments, started from a session's details or as a new meeting with a new session, its bar in the chat with Ask, Answer and Pause, and meeting prompts collapsed in the chat. |
| `internal/clients/ios-ui` | `iosui` | 41 | The iOS app's reading screens: the session list (scope, host and kind filters, stack groups, rows, unread marks), the Paused and Closed sections with Peek and Resume, a session's chat (messages, questions, file links and previews) and the details sheet with snooze, close and pause. |
| `internal/core/architecture-maps` | `arch` | 27 | Architecture maps: the `architectures` a host configures, building a map or a PRs' diff with their commands, the viewer page, Settings → Architectures, the Architecture screen and the review's Architecture view, asking Claude about a box, and talking to a local agent that moves the map. |
| `internal/core/bots` | `bots` | 36 | Bots (old name jobs): agent sessions a host starts from a recipe on a cron schedule, per new GitHub branch, or as one resident session (in Slack, or always on); their config, runs, the `fleet bots` commands, the tick service (launchd, or systemd units), and the web's jobs routes and Bots screen. |
| `internal/core/briefs` | `brief` | 51 | Session briefs: the brief file and its merge rules, model-free extraction from the transcript, background generation (`web.briefs.*`) and the titles it writes, the continue prompt, `fleet brief`, the brief routes and the brief in the web UI. |
| `internal/core/config` | `config` | 30 | The per-machine config file: where it lives, how a missing or broken file is read, the top-level keys, `fleet init`, `fleet config`, `fleet install`, `fleet doctor` and the `spawn: false` switch. |
| `internal/core/diff-review` | `diff` | 45 | The diff reviewer: a session's checkouts and PRs diffed against their base, comment threads typed into the session, side questions answered by a read-only fork, a PR reviewed without a session with notes kept in Fleet, and PlainLang specs read as specs. |
| `internal/core/discovery` | `disc` | 43 | How Fleet finds the live agent sessions on a host, titles them, measures their context and resolves a target, and what `fleet list` prints. |
| `internal/core/embed` | `embed` | 12 | The embed view (`#/embed`): one directory's sessions and their chat for another app to frame; its URL and parameters, allowed directories, list, New session, the session screen without Fleet's navigation, and the `embed` label that sets those sessions aside in Fleet's own list. |
| `internal/core/github-connections` | `ghc` | 31 | GitHub connections: a session follows one pull request as the bridge host's GitHub account. Review requests, replies in its review threads and mentions are typed in; a review request can start a session; `fleet github`, the routes and the web UI. |
| `internal/core/github-identities` | `ghid` | 13 | GitHub identities: a spawned Claude session that acts on GitHub as a GitHub App instead of as the user. The `ghIdentities` config, `fleet gh-identity`, `--gh-identity` and `FLEET_GH_IDENTITY`, how such a session is launched, and how the identity passes through spawns, bots, schedules and web spawns. |
| `internal/core/grouping` | `group` | 46 | Smart grouping: `fleet group` sorts the live sessions into stable work-stream groups (topics) with a model, or by repository, and puts each in one of the user's lanes (by rule, model or default) in the same pass, unless the `lanes` feature is switched off; the one host that runs it for the fleet, `/api/groups`, hand edits and lane pins, Settings → Lanes, and the Board and grouped list of the web UI. |
| `internal/core/host-load` | `load` | 29 | Host load: how a web server samples its machine, the `ok` / `hot` / `critical` levels and the working-session cap that hold new sessions, relief (what it stops or deactivates while critical and restores afterwards), the `resources` config, the owner's alerts and Settings → Host load. |
| `internal/core/hosts` | `hosts` | 29 | How a command or a web request reaches another host: the CLI's ssh dispatch, `fleet exec` and `fleet ssh`, web peers and proxying, shared hosts and the relay; and Settings → Hosts: every host with its reachability, build, load, sessions and roles, a page per host, and moving a role on every host. |
| `internal/core/install` | `install` | 16 | Putting Fleet on a machine and keeping it current: `fleet skill install\|show`, `scripts/deploy.sh` (guards, build, signing, restart, the `web server up` line), `scripts/deploy-all.sh`, `web/bin/dev.sh`, the feature guide (`scripts/guide/`) and the arch viewer copy (`scripts/sync-arch-viewer.sh`). |
| `internal/core/lifecycle` | `life` | 20 | How a live session is marked done, set aside or read: `fleet done`, `fleet ask-done`, `fleet snooze`, `fleet read` and the unread mark, the marks `fleet list --json` and `GET /api/fleet` carry, and how the web UI shows them. |
| `internal/core/productive-connections` | `pc` | 31 | Productive connections: a session follows one Productive task as the bridge host's Productive account. Comments and changes are typed in, throttled; it answers with `fleet productive reply`; a mention can start a session; the routes and the web UI. |
| `internal/core/productive-chat-connections` | `pchat` | 29 | Productive chat connections: Fleet as the external runtime of a Productive chat agent (contract v1). The bridge holds the realtime socket (falling back to long-polls), acks a wake once it is handed to a session, a wake starts a session per chat, messages go in batched once it is idle, merged wakes bring their missed messages, it answers with `fleet productive-chat reply` as the agent, working status, the device login, sleep and wake, the blocked notice, the guard, the routes and the CLI. |
| `internal/core/productive-tasks` | `tasks` | 28 | The user's open Productive tasks: `fleet tasks` (columns, cache, the `tasks` config and its token), `fleet task show\|status\|spawn\|schedule` (moving a task between workflow statuses, a session on it now or on its start date), and the web Tasks screen with its routes. |
| `internal/core/prs` | `prs` | 36 | The GitHub pull requests that need the user: `fleet prs` (columns, @mentions, cache, seen and dismissed marks, local worktrees), `fleet pr checkout\|spawn\|seen\|approve\|dismiss\|sync\|cleanup-worktrees`, the `prs` config, and the web Pull requests screen with its routes. |
| `internal/core/queue` | `queue` | 12 | The prompt queue: messages typed while a session works wait on the session's host and go in one per run once it is idle; its storage, routes and the web UI's queue panel. |
| `internal/core/recovery` | `recov` | 43 | Session recovery: the per-machine snapshot of what runs, dormant sessions after a reboot, slept sessions (Pause), recently closed sessions, why each ended, `fleet restore`, `fleet sleep` and `fleet close-reason`, `restore.onBoot`, and the web's dormant routes and their status codes. |
| `internal/core/repos` | `repos` | 18 | Keeping the git checkouts under a few roots fresh: `fleet repos`, `fleet repos sync` (fetch, then fast-forward only), the `fleet.repos` launchd agent, the `repos` config, and Settings → Git repos with its routes. |
| `internal/core/schedule` | `sched` | 16 | Scheduled sessions: one-off sessions a host starts later, at a time or on a Productive task's start date; `fleet schedule`, its state file, how the bots tick fires them, and the web's Later option and schedule routes. |
| `internal/core/session-control` | `ctl` | 26 | How Fleet drives a live agent session — peek, send, keys, rename, name --apply, handoff, kill — and the watch dashboard. |
| `internal/core/slack-connections` | `slack` | 87 | Slack connections: a session talks, for a while, with the people in one Slack thread, channel or DM through the bridge's Slack app. Also the rules every connection shares: bridges, untrusted text, sleep after idle (`connections.keep`) and wake, and the Connections views of the web UI. |
| `internal/core/spawn` | `spawn` | 33 | Starting a new agent session: `fleet spawn` and `fleet handoff`, the web's New session form and `POST /api/hosts/:host/spawn`, start directories (`spawnDirs`), and each harness's launcher, models and default model and effort. |
| `internal/core/spec-map` | `specmap` | 32 | The spec map: the PlainLang modules and concepts of a reviewed session's checkouts and PRs as one graph, base against head, with an agent layer over it; `fleet spec-map` to read and annotate it, the Map view of the diff reviewer, Enrich and talking through the map. |
| `internal/core/stacks` | `stack` | 59 | Session stacks: sessions on one or several hosts sharing one StackBrief; the stack file, members, the lead and the context lines siblings start with, `fleet stack`, `stacks.*` and `web.stacks.syncMinutes`, the stack routes and how the web UI groups a stack. |
| `internal/core/tmux` | `tmux` | 20 | The `fleet tmux` commands — list, enter, last, new, kill, rename and stale — that manage the tmux sessions of a host, with their matching rules and JSON shapes. |
| `internal/core/tui` | `tui` | 20 | The `fleet watch` dashboard on a terminal: its bands, how width and height shape each session's lines, the header, the events pane, selection, the rows toggle, the rename line, title suggestions and the help overlay. |
| `internal/core/usage` | `usage` | 36 | Subscription usage and fallback: `fleet usage` (the Claude and ChatGPT plan limits), the `usage` config, which harness a spawn at its limit starts on, the usage alerts, and the web routes and screens for them. |
| `internal/core/veranda-connections` | `ver` | 52 | Veranda connections (opt-in): a session talks, for a while, with the guests of one room of Veranda, a separate self-hosted group chat. The `veranda` config, the bot API, passphrases, shared rooms, what Fleet enforces, guest text, files and polls in the prompt, delivery, sleep and wake, the end, state and audit, `fleet veranda`, the routes and the web UI. |
| `internal/core/web-access` | `access` | 14 | Who may reach a Fleet web server: the listen addresses, the Host and Origin guard, the optional token auth (`web.auth`) and the sandbox of the file-serving routes. |
| `internal/core/web-api` | `api` | 22 | The cross-cutting rules of the web server's HTTP API: error shape and status codes, `/api/health`, `/api/settings`, the local entry and warm snapshot of `/api/fleet`, static UI serving with its default palette, the \"Fleet isn't set up yet\" page and prompt, and `fleet web serve\|build\|install-service`. |
| `internal/core/web-chat` | `chat` | 39 | The session chat of the web UI and what serves it: reading a transcript into messages, Claude's AskUserQuestion prompts, uploads, file links and previews, composer autocomplete and quick replies, \"Open in editor\" links, the wrapping of untrusted text and the `claude -p` login hint. |
| `internal/core/web-session` | `sessui` | 37 | The web UI's session screen (`#/s/<host>/<id>`): header and notices, read-only states, chat polling and scrolling, the outbox with its undo window, drafts, composer chips and attachments, the details panel and its actions, the snooze picker, title editing and Peek. |
| `internal/core/web-shell` | `shell` | 65 | The web UI's shell: hash routes, phone and desktop layouts, polling `/api/fleet` and `/api/settings`, the setup screen, what each browser keeps, the session list (search, filters, rows), the desktop top bar, host rail and board flyout, the command palette, keyboard shortcuts, the scratchpad, and Settings with its General and Status sections. |
| `internal/features/beads` | `beads` | 9 | Beads: the issues of the `bd` issue tracker that a :Session: works on, found in its :Transcript:, read with this :Host:'s `bd` (`web.beads`) and shown in the session's Details with a viewer. |
| `internal/features/brain` | `brain` | 21 | The Brain: one folder of markdown notes on a :Host: (`web.brain`), browsed and searched in the :WebUi:'s Brain explorer, also through a :Peer:, and offered as `brain:` references by the composer's autocomplete. |
| `internal/features/code` | `code` | 14 | VS Code in Fleet: `/code/<host>/…` serves VS Code's own web UI (`code serve-web`) for a :Host:'s files, through any :WebServer: of the fleet, and the :WebUi: shows it beside a session's chat. |
| `internal/features/dictation` | `dict` | 27 | Dictation: the web UI's one voice recorder behind every microphone button, the server's transcription route (`POST /api/transcribe`) with OpenAI or ElevenLabs Scribe, the speech keys, `web.voice` and the kept takes. |
| `internal/features/features` | `feat` | 23 | The optional-features mechanism: the feature registry, the `web.features.<id>` switches, what each feature still lacks on a host, what switching one off does to others, the features routes and the feature pages of Settings in the web UI. |
| `internal/features/focus` | `focus` | 11 | Focus mode: a toggle in the :WebUi: that runs the :User:'s own focus commands (`web.focus.*`) on the machine they sit at, the state that the toggle shows, and the focus route. |
| `internal/features/inbox` | `inbox` | 47 | The Inbox: one persistent to-do ledger of what waits on the user (SQLite on the inbox host), fed by pull requests, Productive tasks, sessions and Slack; rule-made, closed and reopened items, the change log and undo, horizons and order, the day plan in the calendar's gaps, a session per item, the `inbox` config, `/api/inbox`, the Inbox screen and Settings → Inbox. |
| `internal/features/inbox-steward` | `stew` | 15 | The inbox steward: an always-on bot on the inbox host whose one Claude session keeps the ledger from digests (new Slack messages, evidence that went, rule and user changes, mail and calendar reads) and from what the user tells it; its workspace, brief, pace, `/api/inbox/say` and its state. |
| `internal/features/memos` | `memos` | 26 | Voice memos (`#/memos`): recording a conversation in segments, transcribing each with the memo vocabulary, titling it with `claude -p`, the markdown file it is saved as (`web.memos`), the memo routes and screens. |
| `internal/features/meetings` | `meet` | 17 | Meetings: a memo recording linked to one agent session of any harness that listens as the conversation is transcribed, researches it in the background and answers on `Ask` or `Answer` and remarks unasked; starting one with a new or an existing session, the transcript, ask and end prompts, the meeting bar and the Meetings screen that replaces Voice memos. |
| `internal/features/live` | `live` | 15 | Live voice (opt-in): a meeting without the memo. The session hears the user as transcript chunks of a chosen length (10–60 s), works through subagents and answers in the chat; the Live bar with mic, chunk slider, Hold/Answer, read-aloud and X; one Live per device, deleted when it ends. |
| `internal/features/operator` | `op` | 28 | The voice operator: one long-lived Claude session per host that watches the fleet and acts for the user (`#/operator`, `/api/operator`, `web.operator`), the spoken replies of `POST /api/speak`, and voice mode for any session, its queue of replies read in order and the notice of a voice-mode session that replied elsewhere. |
