#!/bin/sh
# Deploy `main` on every host in the fleet config, in parallel: this machine through
# scripts/deploy.sh, every other host over ssh through the deploy.sh of that host's own checkout.
#
#   scripts/deploy-all.sh
#
# A remote host's checkout is the first of `$FLEET_CHECKOUT` (in the remote login shell),
# `~/Code/fleet`, `~/.local/src/fleet` that holds scripts/deploy.sh. Prints one line per host: the
# last line of its deploy, `deploy: web server up on :<port>` when it went live. Exits 1 when any
# host did not end with that line (unreachable, no checkout, a failed deploy), naming them.
set -u

cd "$(dirname "$0")/.."
config=${FLEET_CONFIG:-$HOME/.config/fleet/config.json}
[ -f "$config" ] || { echo "deploy-all: no fleet config at $config — run scripts/deploy.sh on this machine" >&2; exit 1; }

# One line per host: <name> <ssh alias, or "-" for this machine>.
hosts=$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const self = c.self;
for (const [name, h] of Object.entries(c.hosts || {})) {
  const ssh = name === self ? "" : (h && (h.ssh || h.host)) || "";
  console.log(name + " " + (ssh || "-"));
}' "$config") || { echo "deploy-all: cannot read $config" >&2; exit 1; }
[ -n "$hosts" ] || hosts="local -"

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

remote='for d in "${FLEET_CHECKOUT:-}" "$HOME/Code/fleet" "$HOME/.local/src/fleet"; do
  if [ -n "$d" ] && [ -x "$d/scripts/deploy.sh" ]; then exec "$d/scripts/deploy.sh"; fi
done
echo "deploy-all: no fleet checkout with scripts/deploy.sh on this host" >&2; exit 1'

echo "$hosts" | {
while read -r name ssh; do
  if [ "$ssh" = - ]; then
    ./scripts/deploy.sh >"$out/$name" 2>&1 &
  else
    ssh -o ConnectTimeout=10 -o BatchMode=yes "$ssh" "$remote" >"$out/$name" 2>&1 &
  fi
done
wait
}

esc=$(printf '\033')
failed=""
for name in $(echo "$hosts" | cut -d' ' -f1); do
  last=$(tail -n 1 "$out/$name" 2>/dev/null | sed "s/${esc}\[[0-9;]*m//g")
  printf '%s: %s\n' "$name" "${last:-no output}"
  case "$last" in *"web server up"*) ;; *) failed="$failed $name" ;; esac
done
[ -z "$failed" ] || { echo "deploy-all: not live on:$failed" >&2; exit 1; }
