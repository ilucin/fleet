#!/bin/zsh
# Builds Fleet and installs it on an iPhone connected to this Mac (cable, or the network once
# paired), signed for development with the App Store Connect key from Local.env: the key
# registers the device and makes the profile, no Xcode account needed.
# Usage: scripts/device.sh [device name or id]   (default: the first connected iPhone)
set -euo pipefail
cd "$(dirname "$0")/.."

source Local.env
ASC_KEY_PATH="${ASC_KEY_PATH/#\~/$HOME}"

# "<coredevice id> <udid> <name>" of the wanted (or first) paired physical iPhone.
JSON=$(mktemp)
xcrun devicectl list devices --json-output "$JSON" >/dev/null 2>&1 || true
read -r DEVICE UDID NAME < <(python3 - "$JSON" "${1:-}" <<'PY'
import json, sys
want = sys.argv[2]
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    hw, props = d.get("hardwareProperties", {}), d.get("deviceProperties", {})
    if hw.get("reality") != "physical" or hw.get("platform") != "iOS":
        continue
    name = props.get("name", "")
    if want and want not in (d["identifier"], hw.get("udid"), name):
        continue
    print(d["identifier"], hw.get("udid", ""), name)
    break
PY
) || true
rm -f "$JSON"
[[ -n "${UDID:-}" ]] || { echo "✗ no iPhone paired with this Mac (cable it in, unlock it, tap Trust)"; exit 1; }
echo "▸ Device: $NAME ($UDID)"

xcodegen generate --quiet
xcodebuild -project Fleet.xcodeproj -scheme Fleet -configuration Debug \
  -destination "id=$UDID" -derivedDataPath build/device \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  DEVELOPMENT_TEAM="$TEAM_ID" -quiet build

xcrun devicectl device install app --device "$DEVICE" build/device/Build/Products/Debug-iphoneos/Fleet.app
xcrun devicectl device process launch --device "$DEVICE" io.productive.fleet >/dev/null
echo "✓ Fleet is running on the device"
