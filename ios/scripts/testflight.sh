#!/bin/zsh
# Archives Fleet and uploads it to TestFlight (internal testers), signing with an
# App Store Connect API key: no Xcode account sign-in needed, so it runs headless over ssh.
#
# Needs ios/Local.env (gitignored):
#   ASC_KEY_ID=...        App Store Connect → Users and Access → Integrations → Team Keys
#   ASC_ISSUER_ID=...     same page, above the keys
#   ASC_KEY_PATH=~/.appstoreconnect/private_keys/AuthKey_<id>.p8
#   TEAM_ID=...           the developer team
# The build number is the date and time (YYMMDD.HHMM), so every upload is higher than the last.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f Local.env ]] || { echo "✗ ios/Local.env is missing (see the header of this script)"; exit 1; }
source Local.env
ASC_KEY_PATH="${ASC_KEY_PATH/#\~/$HOME}"
[[ -f "$ASC_KEY_PATH" ]] || { echo "✗ no key at $ASC_KEY_PATH"; exit 1; }
AUTH=(-allowProvisioningUpdates
  -authenticationKeyPath "$ASC_KEY_PATH"
  -authenticationKeyID "$ASC_KEY_ID"
  -authenticationKeyIssuerID "$ASC_ISSUER_ID")

BUILD=$(date +%y%m%d.%H%M)
ARCHIVE="build/Fleet.xcarchive"
echo "▸ iOS build $BUILD"

xcodegen generate --quiet
xcodebuild -project Fleet.xcodeproj -scheme Fleet -configuration Release \
  -destination "generic/platform=iOS" -archivePath "$ARCHIVE" \
  "${AUTH[@]}" DEVELOPMENT_TEAM="$TEAM_ID" CURRENT_PROJECT_VERSION="$BUILD" -quiet archive

mkdir -p build
cat > build/ExportOptions.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>testFlightInternalTestingOnly</key><true/>
</dict></plist>
PLIST

if ! xcodebuild -exportArchive -archivePath "$ARCHIVE" \
  -exportOptionsPlist build/ExportOptions.plist -exportPath build/export \
  "${AUTH[@]}" > build/export.log 2>&1; then
  grep -E "error|EXPORT" build/export.log
  echo "✗ Upload failed (build/export.log)"
  exit 1
fi
echo "✓ Uploaded build $BUILD: it shows up in TestFlight once Apple has processed it."
