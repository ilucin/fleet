# Open questions

Where the code and the docs disagree, or a decision is unclear. Each spec states what the code does today; a question here asks whether that is the intended behaviour. Answer by changing the spec (and the code or docs), then delete the question.

Written 2026-12-05, against `main` at the time the specs were written.

## `internal/core/config` (config)

- §config.cli-reads-leniently — "a present but invalid file is an error" (docs/architecture.md, Config → Rules) vs the CLI: it never refuses; an invalid file degrades to defaults and the reason is shown only by `config show` / `doctor` (crates/fleet/src/core/config.rs:562-596). Also: one wrongly typed key in a typed section (e.g. `"web": { "port": "x" }`) makes the CLI drop the *whole* typed view (every host, self, defaultHost), not just that key (config.rs:590-593). Intended? The web server, by contrast, refuses to start (web/server.mjs:78-83, exit 2).
- §config.show-resolved — `fleet config show --resolved` reports `web.bind` `"0.0.0.0"` when the config has none (crates/fleet/src/cli/config_cmd.rs:52), but the web server binds `127.0.0.1` when there is no config file at all (web/lib/config.mjs:657-660). With no file, `--resolved` reports a bind the server does not use. Spec states the code.
- §config.doctor — docs/cli.md (Hosts table) says `fleet doctor` reports "dispatch mode and why"; the code prints `self`, default host and the mux state (crates/fleet/src/cli/hosts.rs:283-295). Docs stale?
- §config.doctor — a missing `claude` prints a ✘ line but is not counted as a problem (hosts.rs:216-222), so `doctor` can exit 0 with a ✘. Intended?
- §config.set-restart-note — the note lists the top-level key `peers` (crates/fleet/src/cli/config_cmd.rs:139), which neither the CLI nor the web server reads any more (peers come from `hosts.<name>.web`). Leftover?
- §config.spawn-off — the CLI refusal ends with `— start it on another host with -H <host>` (config.rs:433), the web 403 has no such hint (web/lib/config.mjs:305). Two wordings of one refusal: intended?

## `internal/core/hosts` (hosts)

- §hosts.ssh — `fleet -H <remote> ssh <cmd…>` refuses with exit 3 when stdin/stdout is not a terminal, even when a command is given (crates/fleet/src/cli/hosts.rs:96-101), so `fleet ssh <cmd>` cannot run from a script or a pipe (that is what `fleet exec` is for). docs/cli.md (Hosts) says "plain shell on the host" and the `--help` text "or one command". Intended that the one-command form needs a tty too?
- §hosts.exec — a remote `fleet exec` goes over plain ssh, so an unreachable host returns ssh's 255 rather than the exit code 4 every other remote command uses (hosts.rs:68-69 passes `passthrough = true`). docs/cli.md says "`exec` and `ssh` return the remote command's own exit code"; for `ssh` the code does map 255 to 4 (hosts.rs:102 `passthrough = false`). So `exec` and `ssh` differ on an unreachable host. Intended?
- §hosts.peer-token — while a peer's token cannot be read (locked Keychain, file missing or too open), requests to that peer go without it and get 401 from the peer, which the merged fleet shows as `unreachable: HTTP 401` (web/lib/peers.mjs:28-31, 124-127). Fine as is, or should the server say the token is missing?
- §hosts.mine-view — docs/architecture.md (`hosts.<name>.shared`) says shared hosts are left out of "the default view, the Inbox and the waiting count". The UI does that, but when every host is shared, "Mine" shows all hosts (web/ui/src/lib/hosts.ts:41-43), which the docs do not mention. Spec states the code.

## `internal/core/web-access` (access)

- §access.sandbox — docs/architecture.md (Web server, and the `web.files.roots` row: "the sandbox stays `$HOME` + cwd") say files are served only from `$HOME` and the session's cwd. The code also allows Claude Code's per-user temp dir `/tmp/claude-<uid>` when it is owned by the user and not group/other-writable (web/lib/files.mjs:6-8, 99-114, 198-206; test web/tests/files.test.mjs:119). Spec states the code; docs need the third root?
- §access.fail-closed — the 503 text is always "the token is not readable from the Keychain (missing, or the Keychain is locked)" (web/lib/auth.mjs:186), also when the token comes from `web.auth.tokenFile` (a missing or too-open file). Should the message name the file when one is configured?
- §access.secrets — a token, once read, is cached for the life of the process (web/lib/auth.mjs:39-41, 74-75), so replacing it in the Keychain or the file takes effect only after a restart. docs/architecture.md says "a new token signs every browser out" without mentioning the restart. Intended?
- §access.guard-host — web/lib/guard.mjs's header comment still says "The server has no auth of its own" (guard.mjs:1-2), which `web.auth` has since changed. Comment only; no behaviour question.

## `internal/core/discovery` (disc)

- `§disc.harness-transcripts` (Codex time window): code reads Codex transcripts written since **60 s before** the oldest Codex process started, plus files named with an id from a `codex resume <id>` command line (`crates/fleet/src/core/harness.rs` `transcripts`, `since = … - 60_000`). `docs/architecture.md` §Other harnesses says "only files written to since the oldest process started". Spec states the code.
- `§disc.codex-status` (`request_user_input`): code makes a Codex session `waiting` on `request_user_input` with `waiting_for` `request user input` (`harness.rs` `codex_state`, `t.ends_with("approval_request") || t == "request_user_input"`). Not in docs (architecture.md lists only `*_approval_request`). Spec states the code; is this a documented value of `waiting_for`?
- `§disc.list-json` (undocumented fields): `fleet list --json` rows also carry `gh_identity`, `done`, `snooze` and `fallback` (the last only when set: `skip_serializing_if`) — `crates/fleet/src/core/discovery.rs` `struct Session`. The `fleet list --json` table in `docs/architecture.md` lists none of them, and `background.waiting` is only in the prose. Spec lists them; should the docs table grow, and is `fallback` being absent (not `null`) intended for a JSON contract?
- `§disc.autoname-pass` (log/comment vs behaviour): the periodic pass runs `fleet name --all --settled --adopt-tmux` (`web/lib/fleet-cli.mjs` `nameAll`), but the server's start log says `autoname every Nm (fleet name --all --apply)` (`web/server.mjs:736`) and `web/lib/config.mjs:755,765` comments say it "types /rename into sessions". Spec states the command actually run.
- `§disc.autoname-route` (manual run while disabled): `POST /api/hosts/<host>/autoname` runs a pass even when `web.autoName.enabled` is false, because `autoNamer` is always created (`web/server.mjs:108`); only the timer is gated. Intended?

## `internal/core/session-control` (ctl)

- `§ctl.type-tmux` (Enter delay differs CLI vs web): `fleet send` waits 150 ms before Enter only after a multi-line paste, 300 ms after a single line to Codex/pi, and not at all after a single line to Claude (`crates/fleet/src/core/backend.rs` `send`). The web server always waits 150 ms (`web/lib/backends.mjs` `enterDelayMs = 150`). So a single-line web send to Codex waits 150 ms, a CLI send 300 ms. Docs do not say. Which is intended?
- `§ctl.rename-title-check` vs `§ctl.rename-web` (over-long title): the CLI cuts a title to 64 characters (`core/title.rs` `clean_title`), the web route rejects one over 64 with 400 (`web/lib/util.mjs` `validateTitle`). Both are specified as they are; intended difference?
- `§ctl.peek-web` vs `§ctl.peek-cli`: the web peek captures with `-J -S -<lines>` (scrollback, joined lines, default 200), the CLI peek only the visible pane (`capture-pane -p`, default 40). Specified as is.

## `internal/core/tmux` (tmux)

- `§tmux.matching`: code tiers are exact (case-sensitive) > exact ignoring case > prefix > substring (`crates/fleet/src/core/tmux.rs` `match_tier`); `docs/cli.md` says "exact > prefix > substring (case-insensitive)". Same outcome except a case-sensitive exact match beats a case-folded one; spec states the code.

## `internal/core/spawn` (spawn)

- §spawn.web-models / §spawn.harness-list — three different Claude model lists. Code: the web default `DEFAULT_MODELS` is Default, Fable 5.1, Opus 5.5, Sonnet 5 (`claude-sonnet-5`), no Haiku (web/lib/config.mjs:140); the CLI's `claude_models()` is Default, Fable 5.1, Opus 5.5, Sonnet 5.5 (`claude-sonnet-5-5`), Haiku 5.5 (`claude-haiku-5-5`) (crates/fleet/src/core/harness.rs:227). Docs: `web.models` default "Default, Fable 5.1, Opus 5.5, Sonnet 5, Haiku 4.5" (docs/architecture.md, Config table). Which list is intended, and should the two code lists agree?
- §spawn.refuse-no-spawn — the CLI's refusal is `<host> does not run agent sessions (config spawn: false) — start it on another host with -H <host>` (crates/fleet/src/core/config.rs:433); docs/cli.md ("Claude sessions", last paragraph) and the web give the message without the ` — start it …` tail. Spec states "starts with"; confirm the tail is intended.
- §spawn.web-request — the web caps a first prompt at 8000 characters (web/lib/spawn.mjs `validateSpawnRequest`); the CLI has no cap and the docs mention none (only `--slack`'s 4000). Intended difference?
- §spawn.web-default-name / §spawn.cli-tmux-placement — an unnamed web spawn's tmux session is `fw-<HHMMSS>` (web/lib/spawn.mjs `defaultName`), while an unnamed CLI spawn takes the directory's basename, uniquified (crates/fleet/src/core/backend.rs `plan_tmux_target`). docs/architecture.md (`POST …/spawn`) does not say which name a web spawn gets. Keep the difference?
- §spawn.web-tmux-session — the web refuses an existing tmux session name with 409, also for its own generated `fw-<HHMMSS>` (two spawns in the same second collide); the CLI uniquifies a derived name. Intended?

## `internal/core/lifecycle` (life)

- §life.done-stands / §life.done-shown — docs/cli.md (Ask done) says "The mark counts while the session sits idle on it". Code: `fleet list --json` stamps `done` whenever the mark stands (not prompted since), whatever the status (crates/fleet/src/core/done.rs `stamp_done`); only the text view (crates/fleet/src/cli/render.rs:189) and the web UI (web/ui/src/lib/sessions.ts `sessionDone`) require `idle`. Should the JSON carry `done` on a busy row?
- §life.done-stands / §life.snooze-stands — a prompt ends a done mark or a snooze only for Claude sessions: Codex and pi rows never get `prompted_at` (crates/fleet/src/core/discovery.rs:494), so their marks and snoozes stand until the session is gone or `--cancel` / `--clear`. Docs (cli.md Ask done, Snooze) say any prompt ends them. Intended?

## `internal/core/recovery` (recov)

- §recov.list-json — docs/architecture.md (JSON contracts → `fleet restore --json`) gives the list shape as `{ host, bootId, dormant: [DormantView…] }`; the code always adds `closed: [ClosedView…]` (crates/fleet/src/cli/restore.rs `list_json`), as docs/cli.md says. Docs section looks stale; confirm `closed` is part of the contract.
- §recov.closed-list — docs say a closed tmux session is kept "only when it had a Claude pane"; the code keeps one with any agent pane, Codex and pi included (`TmuxSnap::claudes` covers every harness, crates/fleet/src/core/snapshot.rs `add_tmux`). Spec says "agent pane"; confirm.
- §recov.on-boot — `restore.onBoot` runs `restore --all` when the dormant list is non-empty, counting slept entries too (web/lib/dormant.mjs `restoreOnBoot`); with only slept entries it runs a `--all` that restores nothing and logs "restoring N dormant sessions". Harmless, but intended?

## `internal/core/briefs` (brief)

- §brief.cli-regenerate: the code reaches this host's web server at `web.bind` first when it names one address (not `0.0.0.0` / `::`), then `hosts.<self>.web`, then `http://127.0.0.1:<web.port>` (crates/fleet/src/cli/brief.rs `local_web_base` / `web_base`, ~L455-490). docs/cli.md (Briefs table, `--regenerate`) says only "`hosts.<self>.web`, else `http://127.0.0.1:<web.port>`". Spec follows the code; docs need the `web.bind` rung?
- §brief.title: docs/architecture.md (Session titles) says the name cache "merges on write (newer `generated_at` wins)". The web server's writer (web/lib/titles.mjs `createTitleStore().write`, ~L75-95) re-reads the file and overwrites the session's entry unconditionally (no `generated_at` comparison); only the CLI's NameCache merges by `generated_at`. Spec states what titles.mjs does (keeps other entries, prunes > 30 days). Intended?
- §brief.model-call: the brief call drops `--no-session-persistence` once and for the rest of the process when `claude` rejects it (web/lib/briefs.mjs `createClaudeAsk`, ~L85-100); the docs mention the flag but not the retry. Spec states the retry; confirm it is part of the contract a port must keep.

## `internal/core/stacks` (stack)

- §stack.implicit-sync: docs/cli.md (`fleet stack sync` row) says the sync "also runs implicitly (without input) in `list`, `show` and after `spawn` / `add` / `remove`". The code runs it first in `list`, `show`, `new`, `ensure`, `add`, `remove`, `lead`, `rename`, `edit` (local) and `spawn`, and not in `set` or `rm` (crates/fleet/src/cli/stack.rs: each `Ctx::new()?; c.sync()?;`). Spec follows the code.
- §stack.generation: docs/architecture.md says the creation call is "`core::naming::ask_claude` (`-p --model <m> --strict-mcp-config`, tools disallowed …)". Unlike the brief call, it has no `--no-session-persistence` (crates/fleet/src/core/naming.rs `ask_claude` ~L455-468), so every stack creation leaves a transcript of the generation call. Intended?
- §stack.spawn-on: docs/cli.md says the remote sibling is started with "`fleet --local spawn` there over ssh"; the code builds `spawn --dir <dir> [--name …] [--model …] [--harness …] [--backend …] [--tmux-session …] [--window] -- <text>` through `hosts::remote_fleet_command` (crates/fleet/src/cli/stack.rs `spawn_on` ~L1600-1640), which adds the remote prefix. Spec says "`fleet spawn --dir <dir> … -- <text>` there"; fine as long as the prefix is the hosts module's.
- §stack.route-put: the web PUT caps `markdown` at 65536 bytes with 400 `markdown too long (max 65536 bytes)` (web/lib/stacks.mjs `validateStackEdit`), while the CLI refuses over 64 kB with `StackBrief too long (max 64 kB)` (core/stack.rs `human_edit`), exit 1 → HTTP 400 via `stackHttpError`. Same limit, two messages; docs say "At most 64 kB". No action unless one message should win.

## `internal/core/grouping` (group)

- §group.host: docs/architecture.md (Smart grouping → Where it runs) says the pass runs on "`grouping.host`, or — without it — the host whose server has `web.grouping.enabled`". The code needs BOTH on the named host: `enabled: groupingEnabled && (groupingHost == null || groupingHost === self)` (web/lib/config.mjs ~L783-789), with `web.grouping.enabled` defaulting to false. So `grouping.host: "workstation"` alone runs nothing anywhere. Spec follows the code; docs should say the named host still needs `web.grouping.enabled`?
- §group.repo-fallback / §group.board-fallback: the CLI's repository rule (crates/fleet/src/core/grouping.rs `repo_of`) cuts at the first `.worktrees` or `worktrees` path segment (and a `.claude` before it) and returns the segment before; the UI's (web/ui/src/lib/groups.ts `repoOf`, `WORKTREE_RE`) strips only a trailing `/(.claude/worktrees|.worktrees|worktrees)/<x>(/…)?`, and its group id is `repo:<full path>` with label the basename, vs `repo-<slug>` in the CLI. Two sessions in different repos with the same basename merge in the CLI fallback but not in the UI one. Intended?
- §group.state-file: `groups.json` is written with the default file mode (crates/fleet/src/core/grouping.rs `State::save_to`), unlike briefs and stacks (`0600`). It holds session titles and first-prompt-derived names. Intended?

## `internal/core/queue` (queue)

- §queue.state-file (counts): `createPromptQueue().counts()` ("how many prompts wait per session id, for list badges") is exported but nothing calls it — no route or `/api/fleet` field carries queue counts. Spec leaves it out. Is a list badge planned, or is `counts()` dead code? Evidence: web/lib/queue.mjs:223; no caller in web/lib/api.mjs or web/server.mjs.
- §queue.composer: the composer queues only while the session is `busy` (web/ui/src/screens/SessionScreen.tsx:351, `queueing = status === 'busy'`); while it is `waiting` a typed message is sent directly, although the server never delivers queued items to a `waiting` session (web/lib/queue.mjs:169). Intended (typing answers the question), or should `waiting` queue too? Spec states the code.

## `internal/core/schedule` (sched)

- §sched.task-follow: a task read that fails after the entry's `at` is retried on every tick (every minute) with no backoff, since `checkedAt` is only bumped when the failure happens before `at` (crates/fleet/src/cli/schedule.rs:290-305). A Productive outage hits the API once a minute per due task-linked entry. Intended? Docs (docs/cli.md → Scheduled sessions) are silent. Spec states the code.
- §sched.web-add: the web checks `time` with `^\d{1,2}:\d{2}$` (web/lib/api.mjs:169), so `9:00` passes; the CLI parses `%H:%M` (crates/fleet/src/core/schedule.rs `parse_time`), which also takes `9:00`. Consistent today; noted only because the docs say `HH:MM`.

## `internal/core/bots` (bots)

- §bots.web-actions: `POST …/jobs/:name/retention` accepts `^(never|\d+(\.\d+)?[mhd]?)$` (web/lib/jobs.mjs:105), so `1.5h` passes the web check, but the CLI's span parser rejects decimals (crates/fleet/src/core/tmux.rs:419 `parse_span`), so the request ends as a 502 with the CLI's error instead of a 400. Should the web regex drop decimals? Spec states the code.
- §bots.run: the busy check runs before the GitHub refusal (crates/fleet/src/cli/jobs.rs:767-795), so `fleet bots run <github-bot>` while one of its sessions works says `still working … pass --force`, and the web answers 409 `busy: true`; with `--force` it then refuses anyway. Should a GitHub bot be refused first? Spec lists both messages without ordering.
- §bots.config: docs/architecture.md:212 (config row `bots`) lists `{ schedule | on, dir, prompt | promptFile, command, harness, model, ghIdentity, enabled, keep, sessionName }` and omits `pull` and `closeDone`, which the code reads (crates/fleet/src/core/jobs.rs `job_from_value`) and docs/cli.md documents. Doc gap.
- §bots.resident: crates/fleet/src/core/jobs.rs (module comment) and cli/jobs.rs name the Slack side `fleet slack link` / "link", while docs/cli.md → Resident bots and the CLI users see `fleet slack connect` / "connection". The spec uses "connect"; check which name the slack-connections module uses.
- §bots.retention: on a tick where a scheduled slot is `skipped` (a session still busy), the loop `continue`s before `cleanup`, so that bot's due sessions are not closed on that tick (crates/fleet/src/cli/jobs.rs:938-940). Harmless (next tick closes them) but asymmetric; spec does not mention it.

## `internal/core/repos` (repos)

- §repos.web-get: the web reads spans as `<1–5 digits><m|h|d>` only (web/lib/repos.mjs:17 `SPAN_RE`), while the CLI also takes a bare number of hours (crates/fleet/src/core/tmux.rs:419). A config `"every": "12"` syncs every 12 h in the CLI, but Settings → Git repos shows (and a Save writes back) the default `24h`. Align the web with the CLI, or have the CLI refuse bare numbers here?

## `internal/core/usage` (usage)

- §usage.web-spawn — `ignoreLoad: true` on a web spawn also skips the usage hold: the spawner's `force` (set from `body.ignoreLoad`) bypasses both the load hold and `d.hold` (web/lib/spawn.mjs:266-270). docs/architecture.md (Subscription fallback) only describes `noFallback` and the 409 retry; `ignoreLoad` is documented for host load only. Intended that "Start anyway" on a busy host also overrides a usage hold?
- §usage.ui-page / §usage.text-view — the bands differ: the web UI counts severity `limited` as red (web/ui/src/lib/usage.ts `usageLevel`), the CLI's bar does not (crates/fleet/src/cli/usage.rs `bar`: `critical`, `exceeded`, `blocked`). docs/architecture.md says only "severity is the endpoint's (open set)". Should both use the same set?
- §usage.web-spawn — the web server asks `fleet usage check` only when its own `config.usage.enabled` (read at start, updated by a Settings save) is on (web/server.mjs:462), while the CLI reads `usage` on every run. A `fleet config set usage.enabled true` therefore takes effect for CLI spawns at once but for web spawns only after a restart. docs/architecture.md (Config table, `usage`) says "Read on every CLI run; the web server applies a Settings save at once" — confirm a CLI-side change needing a restart is intended.

## `internal/core/host-load` (load)

- §load.cap — "spawns from this web server count for 30 s" (docs/architecture.md → Host load → The cap): in code a spawn is counted when it passes the load check (web/server.mjs:456-460 `busy` calls `noteSpawn()`), before the usage check, the dir check or tmux; a spawn that then fails still counts, and a spawn sent with `ignoreLoad: true` (force) skips `busy()` and is never counted. Intended?
- §load.hysteresis — the wait to go up uses the level of the current sample: after 200 s of `hot` samples one `critical` sample turns the state `critical` at once (200 ≥ `criticalEnterSeconds` 180, counted from the first `hot` sample), web/lib/load.mjs `step`. docs say "→ critical once that has held for criticalEnterSeconds (3 min)". Is counting the hot time toward critical intended?

## `internal/core/web-chat` (chat)

- §chat.claude-login-hint — the two "logged out" tests differ: web/lib/claude-login.mjs `LOGIN_RE` matches `oauth token (has )?expired` and `login (has )?expired`; the Rust mirror crates/fleet/src/core/naming.rs:413 `is_login_error` matches any `token expired` / `token has expired` (no `oauth`) and the same login phrases. The JS file says "Mirrored in … naming.rs". Should they match exactly? Spec states it loosely ("an expired OAuth token or login").
- §chat.uploads — the web UI refuses a file over `uploads.maxMB` before sending (web/ui/src/lib/attach.ts `overLimit`), but `maxMB` comes from the serving host's `GET /api/settings`, not from the session's host, whose own `web.uploads.maxMB` is what its server enforces (web/lib/uploads.mjs). With different limits on two hosts the browser check uses the wrong one. Intended?

## `internal/core/web-api` (api)

- §api.route-ownership / access — web/README.md (first paragraph) says the server has "no auth (keep it on a private network …)", while the code has optional token auth (`web.auth`, web/lib/auth.mjs; docs/architecture.md config table). README outdated?
- §api.static — a path outside `/api/` that is not a file answers 404 JSON `not found` (web/lib/app.mjs `serveStatic`); there is no SPA fallback to `index.html`. Fine today because the UI routes by hash (`#/usage`), but a port that adds history routing would need it. Confirm hash routing is the contract.

## `internal/core/prs` (prs)

- §prs.checkout-new (fork branch): docs/cli.md (`fleet pr checkout`) says "Existing branches are never reset or moved", but a fork PR's fetch is `git fetch --quiet origin +pull/<n>/head:refs/heads/pr-<n>` (forced), which moves an existing local `pr-<n>` that no worktree has checked out (crates/fleet/src/core/prs.rs:1612-1619). The spec states the forced fetch. Is moving `pr-<n>` intended (the comment says "it is ours")?
- §prs.dismissed-hidden: docs say a dismissed PR is hidden "until it gets new commits (its head moves)". A PR dismissed while not in the cache gets `head: null` and stays hidden until the 180-day mark expires, whatever its head does (prs.rs:1226-1233, 1236-1249). Spec states the code.
- §prs.web-spawn: `POST …/prs/spawn` starts in the deepest spawn dir holding the worktree, else in the worktree itself, with no allow-list check (web/lib/api.mjs:2789, prSessionDir 2817-2824), while `/spawn` and `tasks/spawn` require a dir inside the spawn dirs. A `prs.worktrees` outside every spawn dir therefore spawns outside the allow-list. Intended? Spec states the code.
- §prs.column-flag: `fleet prs --help` lists "waiting-on-me, review-mine, ready-to-merge-mine, draft-mine, waiting-on-author" (crates/fleet/src/main.rs:637) and omits `unseen-mentions`, which the code accepts (prs.rs Column::parse). Doc-only gap.
- §prs.web-actions: the web route accepts only `owner/repo#n` (web/lib/api.mjs:157 PR_REF_RE), while the CLI also takes `repo#n` and URLs. Spec states each surface as it is.

## `internal/core/github-identities` (ghid)

- §ghid.pane-tag: only the tmux backend tags the pane with `@fleet_gh_identity` (crates/fleet/src/core/backend.rs:803-805); a `fleet spawn --backend iterm` under an identity still runs as the App but `fleet list` reports `gh_identity: null` for it. docs/cli.md says "The pane carries the option" without the tmux-only caveat. Intended? Spec says "a tmux pane".
- §ghid.web-spawn: the web server checks `ghIdentity` against the `ghIdentities` it read once at start (web/server.mjs:79 loadConfig, :452 passes `config.ghIdentities` to the spawner; `GET …/harnesses` lists the same start-time list, web/lib/api.mjs:2555), while the CLI reads the config on every call. A newly added identity is refused (400) by web spawns until the server restarts. Intended? Spec states only the check, not when the list is read.

## `internal/core/productive-tasks` (tasks)

- §tasks.web-session-link: docs/cli.md (`fleet task spawn`) says the web UI links a session to a task by the URL early in its first prompt; the UI actually reads the session's display `title` (web/ui/src/lib/tasks.ts linkTasks: `taskIdsIn(s.title)`). A named or renamed session whose title no longer holds the link loses its task chip unless its PR links the task. Spec states the code (title). Intended?
- §tasks.web-task-field / §tasks.ref: the CLI accepts any `app.productive.io/<anything>/tasks/<id>` (crates/fleet/src/core/tasks.rs task_ids_in, parse_ref), but the web routes and the UI's link finder require the organization segment to be `<digits>-<slug>` (web/lib/api.mjs:171 TASK_URL_RE; web/ui/src/lib/tasks.ts TASK_LINK_RE). So a PR linking `app.productive.io/acme/tasks/5` has `tasks: ["5"]` from the CLI while the same link typed into a session is not matched by the UI. Spec states each surface as it is.

## `internal/core/slack-connections` (slack)

- §slack.resident: a resident bot's connection is made without `keep` (crates/fleet/src/cli/slack.rs `link_spawned` / `relink_session` bodies have no `keep`), so it gets the default `connections.keep` (60 min) and the bridge puts the resident's session to sleep after an hour idle (web/lib/slack.mjs `rest`). docs/cli.md → Resident bots says "nothing closes a resident's session" (and host-load relief exempts residents). The bot tick then sees no live session and starts a new one, while the old connection stays active on the same channel. Should a resident connect with `keep: never`? Spec states the code.
- §slack.ui-connect: docs/architecture.md → Connections in the web UI says GitHub and Productive are offered "only for sessions on their bridge's host"; web/ui/src/components/ConnectionsSection.tsx (`available`) offers them whenever the bridge is enabled, and the bridges reach sessions on any host. Doc stale? Spec states the code.
- §slack.spawn-cli: `fleet spawn --slack` (and resident bots) require this host to be `slack.host` (crates/fleet/src/cli/slack.rs `check_linkable`), while the web `POST /api/hosts/:host/spawn` with `slack` accepts any host whose bridge (`slack.bridges[host]` or `slack.host`) is reachable (web/lib/api.mjs `spawnSlackRequest`). The CLI refuses spawns the web allows. Intended?
- §slack.deliver: docs/architecture.md → Slack connections says messages go "as one prompt under 8000 chars"; the code caps prompts at 7500 (web/lib/slack.mjs `MAX_PROMPT`, the send cap being 8000). Spec says 7500.
- §slack.cli-transport: the unreachable-server message says "Slack and GitHub connections run in it" and the curl error names only `fleet slack` and `fleet github`, though `fleet productive` uses the same transport (crates/fleet/src/cli/slack.rs `request_within`). Cosmetic.

## `internal/core/github-connections` (ghc)

- §ghc.wake: docs/architecture.md (GitHub connections; Connections: sleep and wake) say a new session takes over "after two failed tries". web/lib/github.mjs `wake()` has no early return after a failed restore: when neither `fleet restore <id>` nor `--closed <id>` brings it back, it falls through to `startSession({ takeOver })` in the same try, so the takeover comes after the first failed try. Slack waits for 2 counted failures (web/lib/slack.mjs `wake`). Spec states the code.
- §ghc.wake / §ghc.takeover: a connection whose session runs on another host gets restore tries only while `wakeTries <= 2`; after that `wake()` neither restores nor takes over (`if (!spawn || (l.host && l.host !== self)) return`), so it stays asleep for good while events pile up (web/lib/github.mjs `wake`). Intended?
- §ghc.spawn-config: docs/cli.md → GitHub connections says `github.spawn.keep` defaults to `1d`; web/lib/config.mjs `githubSpawn` leaves it `null`, i.e. `connections.keep` (60 min), as docs/architecture.md's config row says. `DEFAULT_KEEP_MINUTES = 24 * 60` is exported by web/lib/github.mjs:61 and web/lib/productive.mjs:49 but used nowhere. Spec states the code.
- §ghc.cli: the `--keep` help of `fleet github connect` and `fleet productive connect` (crates/fleet/src/main.rs `GithubCmd::Link`, `ProductiveCmd::Link`) says "(default: never)"; the server's default is `connections.keep` (web/lib/keep.mjs `effectiveKeep`). Help text stale.
- §ghc.sweep: docs/architecture.md says an app account (`github.notifications: false`) gets "no spawn"; web/lib/github.mjs `tick` runs the sweep whenever `github.spawn` is set, regardless of `notifications`, so an app account with `github.spawn` would start sessions from `user-review-requested:<app login>` hits. Spec states the code.
- §ghc.cli: `fleet github disconnect` (and `fleet productive disconnect`) send no `bridge` (crates/fleet/src/cli/github.rs `unlink`), so a connection held by a bridge from `github.bridges` goes to `github.host` and answers 404 `no active connection`; Slack's unlink tries every bridge (web/lib/api.mjs `handleSlack`). The web UI passes `bridge`. Intended?

## `internal/core/productive-connections` (pc)

- §pc.wake: same as §ghc.wake — web/lib/productive.mjs `wake()` takes over after the first failed restore, while docs/architecture.md says after two failed tries; and a session on another host is never woken after its second try.
- §pc.view: `retired` is in the view but always `false`: unlike GitHub, nothing puts a spawned session to sleep once its task is closed (web/lib/productive.mjs has no `retire`). docs/architecture.md → Productive connections says "Sleep, resume and take-over as for GitHub connections". Intended that Productive sessions are never retired?
- §pc.spawn: docs say a spawn comes from "the newest comment mentioning the account … by a person in `from`"; web/lib/productive.mjs `maybeStart` takes the newest unjudged mention first and, if its author is not allowed, marks it judged and starts nothing — an earlier allowed mention on the same task in the same read is not considered. Spec states the code.
- §pc.throttle: docs say delivery waits until "the newest event is 20 s (a mention) or 45 s old"; the code measures from when the bridge took the events in (`lastEventAt = now()` in `refresh`), not from the activity's `created_at`. Doc wording; spec states the code.
- §pc.cli: `link_line` reads `number` with `as_str()` (crates/fleet/src/cli/productive.rs), but the view's `number` is the API's `task_number`; if Productive sends it as a JSON number the line shows the task id instead of `#<number>`. Worth checking which type the API returns.

## `internal/core/spec-map` (specmap)

- §specmap.layer-write — patch body limit. Code: `MAX_PATCH_BYTES = 4 * 1024 * 1024` (web/lib/spec-map-annotations.mjs:22), used as the route's body limit (web/lib/api.mjs `bodyLimit: MAX_PATCH_BYTES` on SPEC_MAP_ROUTE, and `readJsonBody(req, MAX_PATCH_BYTES)`). Docs disagree with themselves: the Web API table says `POST a patch … (≤ 256 KB)` (docs/architecture.md, `…/spec-map/annotations` row), while the Agent layer section says "a patch body may be up to 4 MB". The spec states 4 MB; the 256 KB in the route table looks stale.

## `internal/features/features` (feat)

- §feat.missing (code): the `code` feature never gets a `missing` line (web/lib/api.mjs `featuresState`, ~L1511-1528 has no `code` key), so it shows `On`/active even on a host without the `code` CLI, while its `requires` says "VS Code (its `code` CLI) on each host that serves it". Spec states the code (always empty). Intended?
- §feat.missing (inbox): `inboxTokens` is only computed when this server runs the inbox (web/server.mjs ~L186-194). So on the inbox host started with `FLEET_WEB_INBOX=0`, and on every non-inbox peer, the inbox's `missing` is `[]` and the feature reads `active` even when no inbox runs (or the inbox host lacks a token). docs/architecture.md (config `inbox` row) says "without one Settings → Features says so" — true only on the inbox host itself. Intended?
- §feat.missing (inbox) token line vs registry `requires`: INBOX_TOKEN_HINT (web/lib/inbox.mjs ~L568) names `$PRODUCTIVE_API_TOKEN` but not `$FLEET_PRODUCTIVE_TOKEN`, `$GH_TOKEN` or `$GITHUB_TOKEN`, which `inboxTokens` also accepts (~L578-595); the registry's `requires` text (features.mjs ~L23) is a third wording. Docs (architecture.md config `inbox` row) list `$FLEET_PRODUCTIVE_TOKEN`, `$PRODUCTIVE_API_TOKEN`, `$GH_TOKEN` but not `$GITHUB_TOKEN`. Which list is the contract?
- §feat.settings-route: the whole-config check runs `normalizeConfig(next, { env: {}, home: os.homedir() })` (api.mjs ~L1580) — with an empty env, so it does not reproduce env-dependent checks of the running server. Fine as is?

## `internal/features/inbox` (inbox)

- §inbox.config-check vs §inbox.settings-route: the config file accepts `scanMinutes`/`briefMinutes`/`slackMinutes` as any number >= 1, fractions included (web/lib/config.mjs ~L799-804), while `PUT /api/inbox/settings` requires whole minutes 15–1440 / 5–1440 / 1–120 (web/lib/inbox.mjs `checkInboxSettings` ~L68-110). Likewise the config accepts an empty or repeated `workDays`, a `language` over 40 chars, `scanRules` over 8000 chars and `scanRules` equal to the default; the route refuses or normalizes them. Should the config check use the route's bounds?
- §inbox.routes / docs: docs/architecture.md `PUT /api/inbox/settings` row ends "whose `settings` carries the three" (stale: the answer carries all twelve keys plus `defaultScanRules`), and the `GET /api/inbox` row's `usage` lists `{ scan, brief, total }` without `slack` (code: inbox.mjs `usageSummary` ~L470 has `slack`). Docs need updating?
- §inbox.task-items: docs/architecture.md (Inbox table) says productive gives "overdue and due-soon tasks"; the code takes every task in `fleet tasks`' `due` column (inbox.mjs `taskItems` ~L222-245), whatever that column's horizon is. Spec states the code.
- §inbox.slack-when: a poll is due when `slackMinutes − passMs/2` (1 minute) has passed (inbox.mjs `slackDue` ~L800), so with `slackMinutes: 1` it polls on every 2-minute pass at best; docs say "a poller every `slackMinutes`". Fine?
- §inbox.not-here: on the inbox host with the feature on but no token, `GET /api/inbox` names the token; on a peer whose inbox host lacks a token, the proxied GET answers the inbox host's `enabled: false` body with that error (200 passes through). OK — but a proxied non-GET to an inbox host without a token answers 409 from that host; consistent with the spec, noting only.

## `internal/features/operator` (op)

- §op.local-route (usage fallback): `ensure()` starts the operator with `harness: 'claude', force: true` but not `noFallback`, so with `usage.enabled` and Claude at its limit the spawner falls back to Codex/pi (web/lib/spawn.mjs:266-275). `isOperator` only matches `claude` rows (web/lib/operator.mjs isOperator), so that session would never be found as the operator and the next POST would hit `tmux session "operator" already exists` (409). docs/operator.md says the operator is Claude-only. Should the operator spawn pass `noFallback: true`? The spec states only that it runs `claude`.

## `internal/features/code` (code)

- §code.config: `web.code: { "enabled": false }` turns VS Code off (web/lib/config.mjs:705), but the config error says `true, false or { cli }` (config.mjs:702) and docs/architecture.md:176 says "on unless `false` / `null`". Is `{ enabled: false }` a supported value (then document it) or accidental?
- §code.entry / §feat.missing: the `code` feature is always `ready` (web/lib/api.mjs:1515-1527 has no `code` entry), so with `web.code: false`, or no VS Code CLI on the host, Settings → Features shows it `On` and the command palette still offers `Code (VS Code in Fleet, beta)` (web/ui/src/screens/DesktopShell.tsx:519, `settings.code` from web/ui/src/providers/SettingsProvider.tsx:35); the screen then shows "web.code is off…". Should `missing` report `web.code` off / no CLI (the registry's `requires` says "VS Code (its `code` CLI) on each host that serves it", web/lib/features.mjs:41)?
- §code.peer: a server with VS Code off (or the `code` switch off) still pipes `/code/<peer>/…` to a peer (web/lib/code.mjs:183-191 checks `code.enabled` only for its own host; web/server.mjs:703 always creates the proxy). Docs (architecture.md:2172-2188) do not say. Intended?

## `internal/features/dictation` (dict)

- §dict.keep-takes: docs/architecture.md (config row `web.voice`) says "every transcribed voice prompt is saved"; the code saves a take only when the transcript is not empty (web/lib/transcribe.mjs transcribe(): `if (out.text)`), so dropped prompt echoes and silent takes are never kept. The spec follows the code ("every take … that gives text").
- §dict.failed-take-kept: failed takes are always saved to `~/.local/share/fleet/voice-failed` (web/server.mjs:444, `DEFAULT_VOICE_FAILED_DIR`), with no config key, no pruning and no mention in the docs. Intended to grow unbounded?

## `internal/features/memos` (memos)

- §memos.screen: the off message on `#/memos` names only `OPENAI_SPEECH_TO_TEXT_API_KEY` ("This server has no transcription key, so memos are off…", web/ui/src/screens/MemosScreen.tsx:~80), though `ELEVENLABS_API_KEY` with `web.voice.provider: "elevenlabs"` also turns transcription on (web/lib/transcribe.mjs enabled()), and it is also shown when memos are switched off (`web.features.memos: false`), where the cause is the switch, not a key. The spec says only that it shows the server has no transcription key.

## `internal/features/brain` (brain)

- §brain.complete vs §brain.hidden: the composer's `brain:` list walks the brain folder on its own rules (web/lib/complete.mjs:229-246, 301-307): it skips `.`-names and `node_modules`/`__pycache__`/`target`/`dist`/`build`/`vendor`, but not `web.brain.exclude` nor the root `.gitignore`, which the explorer hides (web/lib/notes.mjs:314-323). So excluded notes' names and titles show in autocomplete. docs/architecture.md:190 says both "read `root`" and that excluded/.gitignored paths are "never served". Should the autocomplete apply `exclude` and `.gitignore` too?
- §brain.routes: the 501 message still names the old key, `notes are not configured on this host (web.notes.root)` (web/lib/api.mjs:2499), and docs/architecture.md:659 says "501 when the host has no `web.notes.root`", while web/ARCHITECTURE.md:229 says `web.brain.root`. Rename the message to `web.brain.root`?

## `internal/features/focus` (focus)

- §focus.toggle-places: the command palette labels the entry from the minutes left only (web/ui/src/screens/DesktopShell.tsx:580, `remaining ? 'Stop focus mode (…)' : 'Start focus mode'`), so while focus is on with an unknown end (a `status` command without an end, or after a server restart) it says `Start focus mode` but its action stops focus (`toggleFocus` flips `status.active`, web/ui/src/hooks/useFocus.ts:66). The top-bar button and the ⋯ menu use `status.active`. Should the palette use `status.active` too?
- §focus.route: a command that times out answers 504 (web/lib/api.mjs:3029), while docs/architecture.md:557 lists only 501 and "502 with the command's message when it fails". Document the 504?
- §focus.config: every host's server builds the focus runner from its own `web.focus.start/stop` (web/server.mjs:609), not only the `web.focus.host` one, so any host with the commands answers `POST /api/hosts/<it>/focus`. Docs (architecture.md:194) say the commands are "read by `host`'s server". Only the UI limits it to `host`. Intended?

## `internal/features/beads` (beads)

- §beads.on / §feat.missing: with `web.beads.enabled: false` the server still builds the reader (web/server.mjs:636-639 checks only the switch and `bd`), so Settings → Features shows Beads `ready`/`active` (web/lib/api.mjs:1526 tests the object, not `beads.enabled`) while every beads route answers `enabled: false`. Should `enabled: false` count as off in the features view (or `web.beads.enabled` be retired in favour of `web.features.beads`)?
- §beads.on: docs/architecture.md:185 says "default on when `bd` is on PATH"; the code also finds `bd` in `/opt/homebrew/bin` and `/usr/local/bin` (web/lib/config.mjs:216-224, resolveBinary). Docs wording only.
