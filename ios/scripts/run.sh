#!/bin/zsh
# Builds Fleet and launches it in the iOS Simulator.
# Usage: scripts/run.sh ["iPhone 18 Pro"]
set -euo pipefail
cd "$(dirname "$0")/.."

DEVICE="${1:-}"
if [[ -z "$DEVICE" ]]; then
  DEVICE=$(xcrun simctl list devices available | grep -m1 -oE 'iPhone [0-9][^(]+' | sed 's/ *$//')
fi
echo "▸ Simulator: $DEVICE"

xcodegen generate --quiet
xcodebuild -project Fleet.xcodeproj -scheme Fleet \
  -destination "platform=iOS Simulator,name=$DEVICE" \
  -derivedDataPath build -quiet build

APP="build/Build/Products/Debug-iphonesimulator/Fleet.app"
xcrun simctl boot "$DEVICE" 2>/dev/null || true
[[ -n "${FLEET_NO_SIMULATOR_APP:-}" ]] || open -a Simulator
xcrun simctl install "$DEVICE" "$APP"
xcrun simctl launch "$DEVICE" io.productive.fleet
echo "✓ Fleet is running on $DEVICE"
