#!/bin/sh
# Copy the architecture viewer into web/arch-viewer from the repo it is developed in
# (github.com/productiveio/architecture-viewer, folder app/viewer/), and stamp the commit it came
# from in web/arch-viewer/SOURCE. web/arch-viewer is a copy: change the viewer at its
# source, commit it there, then sync here.
#
#   scripts/sync-arch-viewer.sh <checkout>        # a checkout of architecture-viewer (holding app/viewer/)
#   scripts/sync-arch-viewer.sh <viewer folder>   # or the folder itself
#
# Refuses a source with uncommitted changes in the viewer folder (the stamp would lie), and a source
# that lacks one of the viewer's files.
set -eu

cd "$(dirname "$0")/.."
[ $# -eq 1 ] || { echo "usage: scripts/sync-arch-viewer.sh <checkout | viewer folder>" >&2; exit 2; }
src=$1
[ -f "$src/index.mjs" ] || src="$src/app/viewer"
files="index.mjs layout.js template.html README.md package.json"
for f in $files; do
  [ -f "$src/$f" ] || { echo "sync-arch-viewer: $src has no $f" >&2; exit 1; }
done
src=$(cd "$src" && pwd -P)
top=$(git -C "$src" rev-parse --show-toplevel)
top=$(cd "$top" && pwd -P)
rel=${src#"$top"/}
if [ -n "$(git -C "$top" status --porcelain -- "$rel")" ]; then
  echo "sync-arch-viewer: uncommitted changes in $rel — commit them at the source first" >&2
  exit 1
fi
commit=$(git -C "$top" log -1 --format=%H -- "$rel")
date=$(git -C "$top" log -1 --format=%cs -- "$rel")

dst=web/arch-viewer
for f in $files; do cp "$src/$f" "$dst/$f"; done
cat > "$dst/SOURCE" <<STAMP
A copy, made by scripts/sync-arch-viewer.sh. Don't edit these files here: change the viewer at its
source, commit it there, and sync again.
repo:   $(git -C "$top" remote get-url origin 2>/dev/null | sed -E 's#^git@github.com:#https://github.com/#; s#\.git$##')
path:   $rel
commit: $commit
date:   $date
STAMP
echo "sync-arch-viewer: web/arch-viewer at $(printf %.12s "$commit") ($date) from $rel"
git status --short -- "$dst"
