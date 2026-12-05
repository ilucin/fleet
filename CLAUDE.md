# fleet — contributor & agent guide

Supervise Claude Code sessions across machines: a Rust CLI (`fleet`) and a zero-dependency Node web
app. Read [README.md](README.md) and [docs/architecture.md](docs/architecture.md) (the overview) first.
How Fleet behaves is specified in [plain/](plain/README.md): PlainLang specs, one module per
subsystem. They are the source of truth for behaviour and contracts.

## Layout

```
Cargo.toml             workspace
crates/fleet/          the `fleet` binary + library
  src/core/            discovery, backends (tmux/iTerm), naming, tmux sessions, hosts/config — no printing
  src/cli/             argument handling and text/JSON rendering
  src/tui/             the `watch` dashboard (ratatui)
  SKILL.md             Claude Code skill installed by `fleet skill install`
  tests/               integration tests
crates/fleet-desktop/  Fleet.app: Tauri 2 shell around the web UI (not a default member — use -p fleet-desktop)
web/                   web server (server.mjs, lib/), Node >= 22, no npm deps
  ui/                  React + shadcn/ui PWA (npm, Vite build → ui/dist, gitignored) — see web/ui/README.md
  arch-viewer/         the architecture map viewer (model JSON → page), dependency-free; docs/architecture-model.md;
                       a copy synced by scripts/sync-arch-viewer.sh (SOURCE names the commit) — don't edit it here
docs/                  setup, architecture overview, CLI reference, migration
plain/                 the behaviour specs (PlainLang): internal/core, internal/features — plain/README.md
scripts/guide/         feature guide: demo API + headless-Chrome screenshots → one HTML page
```

Keep logic in `core`; the CLI, the TUI and any future UI (a second web UI, another TUI) are views
on it.

## Build & test

macOS: needs the Xcode Command Line Tools. If linking fails with an Xcode license error, prefix
cargo with `DEVELOPER_DIR=/Library/Developer/CommandLineTools` (or accept the license).

```sh
cargo build                       # from the repo root
cargo test                        # Rust unit + integration tests
cargo clippy --all-targets -- -D warnings
cargo fmt --check
cargo run -q -p fleet -- --help   # run the CLI from source
cargo test -p fleet-desktop       # the desktop app (crates/fleet-desktop/bundle.sh builds Fleet.app)

cd web && node --test tests/      # web tests (no network, child processes mocked)
cd web/ui && npm ci && npm run build && npm run lint && npm test   # React UI (fleet web build does ci+build)
cd web && node server.mjs         # run the web server against your local config
```

Tests use temp dirs and fixtures (`FLEET_CONFIG`, `FLEET_FIXTURE`, `HOME` pointing into a tempdir) —
never a real home directory, real config or live sessions.

## Git workflow

- Commit and push straight to `main` as soon as a change works: no branches, no PRs. The user
  tests every push right away in the desktop app.
- The desktop app talks to the workstation's web server, which runs from its own checkout: a
  push is live only after `scripts/deploy.sh` runs there (over ssh, from that checkout).
- Deploy every push to **all** hosts in the fleet config, not just the one serving the desktop
  app: each host runs its own web server and CLI, and a spawn or fix on one host may go
  through another's. Run `ssh <host> '~/Code/project/scripts/deploy.sh'` for each (they can run
  in parallel) and check that each one ends with "web server up". A host provisioned by other
  tooling may keep its checkout elsewhere (e.g. `~/.local/src/fleet`): run that checkout's script.
- Commit only your own files, because other sessions may have uncommitted work in the same tree.
- If you hit a conflict because another session is changing the same thing (a rejected push, a
  rebase conflict, overlapping edits), move your work into a git worktree. Rebase it onto `main`
  there, then push.

## Rules

- **Privacy: this repo is public.** Never commit personal config, IP addresses (including
  Tailscale `100.x.y.z` addresses), hostnames, usernames, home paths (`/Users/<name>/…`), emails,
  ssh key names or tailnet names — not in code, tests, fixtures, docs or commit messages. Use
  placeholders: hosts `laptop` / `workstation`, `100.x.y.z`, `~/Code/project`, `$HOME`. Real values
  live only in the user's `~/.config/fleet/config.json`, which is never committed (`config.json` is
  gitignored).
- **JSON contracts are stable APIs**: `fleet list --json`, every other `--json` output, the config
  file shape and the web HTTP API. Adding fields is fine; renaming, removing or retyping one is a
  breaking change — bump the version and update the matching `plain/` spec.
- **The config file is shared**: the CLI owns it, the web server only reads it. Preserve unknown
  keys on rewrite; a missing config must keep single-host local use working.
- **Commands that type into live agents** (`send`, `rename`, `name --apply`, `spawn`, `handoff`,
  web `send`/`keys`/`spawn`) must never resolve an ambiguous target — error with candidates.
- **Mutating tests against real tmux** use throwaway sessions named `fleet-test-*` and clean them
  up; never touch sessions you did not create.
- The web **server** (`web/server.mjs`, `web/lib/`) stays dependency-free (`node:`
  built-ins only) and build-free. npm dependencies live only in `web/ui/`, whose build output
  (`web/ui/dist`) is what gets served and installed.
- **Specs move with the code.** The specs cover all of Fleet: CLI, TUI, web server, web UI, desktop
  app, iOS app and tooling. A change of behaviour or of a contract updates the matching `plain/`
  spec in the same commit (the area → module map is in docs/architecture.md); a new feature or
  surface extends the module it belongs to or adds a new one (unique `key:`, a row in the
  plain/README.md table); removing a feature removes its specs. Validate from `plain/` with
  `plain-parser check <module>.plain --template-dir .`. On a breaking contract change, bump the
  version as above.
- **On a conflict between a doc and a spec, the spec wins**; fix the doc.
- Update `docs/cli.md` (the user reference) when you change a command or flag, and
  `docs/architecture.md` only when the parts, how they talk or a design principle change.
