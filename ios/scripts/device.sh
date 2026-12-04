#!/bin/zsh
# Builds Fleet and installs it on an iPhone connected to this Mac (cable, or the network once
# paired), signed for development with the App Store Connect key from Local.env: the key
# registers the device and makes the profile, no Xcode account needed.
# Usage: scripts/device.sh [device name or id]   (default: the first connected iPhone)
set -euo pipefail
cd "$(dirname "$0")/.."

source Local.env
ASC_KEY_PATH="${ASC_KEY_PATH/#\~/$HOME}"

DEVICE="${1:-}"
if [[ -z "$DEVICE" ]]; then
  DEVICE=$(xcrun devicectl list devices 2>/dev/null \
    | awk '/iPhone/ && !/simulated/ && /connected|available/ {for (i=1;i<=NF;i++) if ($i ~ /^[0-9A-F-]{25,}$/) {print $i; exit}}')
fi
[[ -n "$DEVICE" ]] || { echo "✗ no iPhone connected (cable it in, unlock it, tap Trust)"; exit 1; }
UDID=$(xcrun devicectl device info details --device "$DEVICE" 2>/dev/null | awk -F': ' '/udid/ {print $2; exit}')
echo "▸ Device: $DEVICE ($UDID)"

xcodegen generate --quiet
xcodebuild -project Fleet.xcodeproj -scheme Fleet -configuration Debug \
  -destination "id=$UDID" -derivedDataPath build/device \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  DEVELOPMENT_TEAM="$TEAM_ID" -quiet build

xcrun devicectl device install app --device "$DEVICE" build/device/Build/Products/Debug-iphoneos/Fleet.app
xcrun devicectl device process launch --device "$DEVICE" io.productive.fleet >/dev/null
echo "✓ Fleet is running on the device"
