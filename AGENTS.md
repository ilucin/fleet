# fleet

Supervise Claude Code sessions across machines: a Rust CLI (`fleet`), a zero-dependency Node web
server with a React UI, a desktop shell and an iOS client. [README.md](README.md) and the overview
[docs/architecture.md](docs/architecture.md) say what it is; how it behaves is specified in
[plain/](plain/README.md).

## Facts the code doesn't show

- The user tests every push to `main` straight away in the desktop app, and every host in the fleet
  config runs its own CLI and web server from its own checkout; a spawn or fix on one host may go
  through another's. A push is live only once every host has deployed it:
  `scripts/deploy-all.sh`.
- Other sessions work in this checkout at the same time, often with uncommitted changes.
- `crates/fleet-desktop` is not a default workspace member: a plain `cargo test` skips it.
- `web/arch-viewer/` is a copy synced from another repo by `scripts/sync-arch-viewer.sh`; an edit
  here is lost at the next sync.
- On macOS, a cargo link error about the Xcode license goes away with
  `DEVELOPER_DIR=/Library/Developer/CommandLineTools`.

## Constraints

- **Commit and push straight to `main`** as soon as a change works, no branches or PRs, because
  the user tests each push live. Commit only your own files, since others' work in progress shares
  the tree; when another session's change conflicts with yours, rebase yours in a git worktree.
- **Privacy: this repo is public.** Never commit personal config, IP addresses (including
  Tailscale `100.x.y.z` addresses), hostnames, usernames, home paths (`/Users/<name>/…`), emails,
  ssh key names or tailnet names — not in code, tests, fixtures, docs or commit messages. Use
  placeholders: hosts `laptop` / `workstation`, `100.x.y.z`, `~/Code/project`, `$HOME`. Real values
  live only in the user's `~/.config/fleet/config.json`, which is gitignored.
- **Logic lives in `crates/fleet/src/core`**; the CLI, the TUI and any other UI are views on it, so
  a second view never re-implements a rule.
- **JSON contracts are stable APIs**: `fleet list --json`, every other `--json` output, the config
  file shape and the web HTTP API, because other tools and older peers read them. Adding fields is
  fine; renaming, removing or retyping one is a breaking change: bump the version and update the
  matching spec.
- **The config file is shared**: the CLI owns it, the web server only reads it. Preserve unknown
  keys on rewrite; a missing config must keep single-host local use working.
- **Commands that type into live agents** (`send`, `rename`, `name --apply`, `spawn`, `handoff`,
  web `send`/`keys`/`spawn`) never resolve an ambiguous target: they error with candidates, since a
  wrong guess types into someone else's session.
- **Tests never touch a real home directory, real config or live sessions**: they use temp dirs and
  fixtures (`FLEET_CONFIG`, `FLEET_FIXTURE`, `HOME` in a tempdir). Mutating tests against real tmux
  use throwaway sessions named `fleet-test-*` and clean them up.
- **The web server** (`web/server.mjs`, `web/lib/`) stays dependency-free (`node:` built-ins only)
  and build-free, so any host with Node runs it from a checkout. npm dependencies live only in
  `web/ui/`, whose build output is what gets served.
- **Specs move with the code.** The `plain/` specs describe every surface of Fleet and are the
  reference a port of Fleet into another copy must not break, so a spec that lags the code
  misleads that port. A change of behaviour or of a contract, an added feature or a removed one,
  changes the specs in the same commit; conventions and validation are in
  [plain/README.md](plain/README.md). On a conflict between a doc and a spec, the spec wins.
- **Text that steers agents follows the
  [Agent Setup Standard](https://github.com/productiveio/work/blob/main/knowledge/processes/agent-setup-standard.md)**:
  this file, the `fleet` skill (`crates/fleet/SKILL.md`), and the prompts and intros Fleet puts into
  sessions, because they load in sessions nobody had in mind when writing them. Changes to them cite
  its rule ids.
- `docs/cli.md` is the user reference for commands and flags and changes with them;
  `docs/architecture.md` changes only when the parts, how they talk or a design principle change.
