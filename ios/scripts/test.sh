#!/bin/zsh
# Runs the unit tests (FleetTests: the pure logic, e.g. the voice queue) in the iOS Simulator.
# Usage: scripts/test.sh ["iPhone 18 Pro"]
set -euo pipefail
cd "$(dirname "$0")/.."

DEVICE="${1:-}"
if [[ -z "$DEVICE" ]]; then
  DEVICE=$(xcrun simctl list devices available | grep -m1 -oE 'iPhone [0-9][^(]+' | sed 's/ *$//')
fi

xcodegen generate --quiet
xcodebuild -project Fleet.xcodeproj -scheme Fleet \
  -destination "platform=iOS Simulator,name=$DEVICE" \
  -derivedDataPath build -quiet test
echo "✓ Tests passed on $DEVICE"
