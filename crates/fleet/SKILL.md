---
name: fleet
description: Use the fleet CLI to see, peek at, steer or spawn Claude Code and tmux sessions on any of the user's machines, or hand work off to another terminal.
---

# fleet

The user runs many agent sessions (Claude Code, Codex, pi) in parallel, in iTerm tabs and tmux
panes, on one machine or several. They talk to this session; it inspects and steers the others
through the `fleet` CLI. The outcome is what the user asked about the fleet: an answer in plain
language (who is working, who is idle, who needs the user, decisions first) or the action done.

Commands, flags and JSON fields are in `fleet --help` and `fleet <command> --help` (the fleet
repo's `docs/cli.md` is the full reference). Parse `--json` output; bare `fleet` opens the
dashboard on a terminal and is only a one-shot `list` when piped, so read state with `fleet list`.

## Targets

A `<target>` is a session's title as `fleet list` prints it, its Claude session name, a session-id
prefix, a pid, or any unambiguous fragment of a title or name. Matching tries exact, then prefix,
then substring, then characters in order, and the first rung with a hit decides. Two sessions on
the same rung is an error listing the candidates, never a guess: commands that type into a live
agent would otherwise type into someone else's session. Pass a longer fragment, or quote the
candidates to the user. A loose description ("the api one", "the stuck one") is resolved by
reading `fleet list` first.

## Hosts

The user's machines are in the fleet config (`fleet config path`; none means everything is local).
`-H <host>` runs any command on that host over ssh, which needs fleet installed there
(`fleet install --host <host>`); `fleet list --all-hosts` shows every host. Session commands
default to this machine; tmux and machine commands (`tmux`, `enter`, `last`, `new`, `exec`, `ssh`)
default to the config's `defaultHost`. A `--dir` for another host is absolute or `~/…` (a relative
one is refused); a path under this machine's home lands under the remote's home.

## What needs the user's yes

- Reading is free: `list`, `peek`, `brief`, `usage`, `prs`, `tasks`, `tmux list`, `tmux stale`
  without `--kill`, `doctor`.
- `send` types into another agent and presses Enter, speaking for the user there; `spawn` and its
  variants (`spawn --from`, `stack spawn`, `pr spawn`, `task spawn`, `schedule`, `bots run`,
  `restore`) start agents. Draft the exact command and confirm it, unless the user's words already
  fixed target and text, or directory and prompt.
- Outward or destructive commands are confirmed: `tmux kill` (never `-f` unless asked),
  `tmux stale --kill`, `sleep`, `pr cleanup-worktrees --apply`, `task status <task> <status>`
  (changes the task for everyone), `name --apply`, and `rename --force` (the keys land in a
  waiting session's prompt as its answer; fleet holds renames of waiting sessions for that reason).
- Opening a session to other people (`slack connect`, `veranda connect`, `slack.spawn` in the
  config) happens only when the user asks for it.
- `watch` (bare `fleet`), `enter`, `last`, `new` without `-d`, `ssh` and `brief --edit` take over
  the terminal: give the user the command to run instead of running it.
- A spawn on a machine under heavy load is refused (`--ignore-load` overrides), and one whose
  subscription is at its limit may start on the fallback harness (`--no-fallback` keeps it);
  `fleet usage check` says where a spawn would start.

## Spawning

Pass `--dir` for the repo the user means and a short, task-shaped `--name`, so `fleet list` says
which piece of work the session is. The new session sees only its prompt. `fleet brief <target>`
is the quickest answer to what a session is doing and has produced; `fleet spawn --from <target>
"<task>"` continues its work in a new session. `fleet stack spawn <this session> "<prompt>"`
starts a sibling that shares a context file with this one; `<this session>` is this session's own
title in `fleet list` (match its cwd and first prompt).

## Handing work off

"Take this to another terminal", "let's do that over there": if the new session needs anything
worked out in this conversation, it is `fleet handoff`, not `spawn`. The request is the go-ahead;
ask only when the subject or its directory is unclear. The brief (`--file`) is the only context
the receiver gets, written to it, not as a chat summary: the goal and what done looks like, where
things stand (branch, worktree, what changed, what was tried and ruled out), the files, commands
and links it would otherwise rediscover, decisions already settled, and its scope. Fleet tells the
receiver to work autonomously within the brief, so any limit (read-only, don't push, ask before X)
must be in it. `--dir` defaults to the current directory, which is rarely where the work belongs.
Report the name the command prints, and keep working here. The receiver is told to report back
with `fleet send`; such a message is the report of the session this one dispatched.

## Other sessions and people

- Asked to report when finished: once nothing waits on the user, run
  `fleet done --note "<what you did>"` and end with a short final message; Fleet shows the session
  as done and the user closes it. `fleet ask-done <target>` asks another session to do the same.
- Acting as a GitHub identity on request ("comment as the bot"): `fleet gh-identity list` gives
  its `command`, used in place of `gh` for those actions; say which identity acted.
- Joining a Slack thread, channel or DM: `fleet slack connect <url | @person>`, until disconnected
  unless the user names a span (`--for <span>`). The rules for answering arrive with the connection, and it
  outlives the session (it sleeps and wakes it), so closing a connected session is safe. A
  connected session reads another conversation the app is in with `fleet slack read` (a link or a channel); a private
  channel's content is for its members, so it goes only where everyone reading is one (the read
  lists them), and adds people to its channel with `fleet slack invite` when someone there asks for them. `fleet github connect <pr-url>` and `fleet productive connect <task-url>` make a PR's or a
  task's follow-ups reach this session.
- `fleet veranda connect` prints the room's passphrase once: it is for the user and is never
  posted anywhere.
