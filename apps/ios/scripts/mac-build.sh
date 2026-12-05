#!/usr/bin/env bash
# The one command on the owner's Mac (V/ios/README.md): builds the Go framework, runs PolyforgeCore's tests, generates
# the Xcode project, builds the app signed with the Apple ID set up in Xcode (free Personal Team is fine), installs it
# on the connected iPhone and launches it.
#   ./scripts/mac-build.sh                 auto-detects the team (single "Apple Development" certificate) and the iPhone
#   TEAM_ID=ABCDE12345 ./scripts/mac-build.sh
#   BUNDLE_ID=dev.polyforge.ios.yourname ./scripts/mac-build.sh   (if a free account cannot register dev.polyforge.ios)
#   DEVICE=<name or UDID>   SKIP_GO=1 (reuse Frameworks/Tsbridge.xcframework)   SKIP_TESTS=1   NO_INSTALL=1
# Writes only under V/ios (Frameworks/, build/, Polyforge.xcodeproj, App/Resources/licenses-go.json).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
say() { printf '\n== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[[ $(uname -s) == Darwin ]] || die "run this on the Mac"
command -v xcodebuild >/dev/null || die "Xcode is not installed (App Store → Xcode)"
xcv=$(xcodebuild -version | awk 'NR==1{print $2}')
[[ ${xcv%%.*} -ge 16 ]] || die "Xcode $xcv is too old: Xcode 16 or newer is needed (iOS 18 SDK)"
xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1 || die "select the full Xcode: sudo xcode-select -s /Applications/Xcode.app"
for tool in xcodegen go; do
  if ! command -v "$tool" >/dev/null; then
    command -v brew >/dev/null || die "$tool is missing; install Homebrew (https://brew.sh) or $tool yourself"
    say "installing $tool (Homebrew)"
    brew install "$tool"
  fi
done

BUNDLE_ID=${BUNDLE_ID:-dev.polyforge.ios}
if [[ -z ${TEAM_ID:-} ]]; then
  # The Team ID is the OU of the "Apple Development" certificate Xcode created for the Apple ID.
  teams=$(security find-certificate -a -c "Apple Development" -p 2>/dev/null \
    | awk '/BEGIN CERT/{c=""} {c=c $0 "\n"} /END CERT/{print c | "openssl x509 -noout -subject -nameopt multiline"; close("openssl x509 -noout -subject -nameopt multiline")}' \
    | awk -F'= ' '/organizationalUnitName/{print $2}' | sort -u)
  n=$(printf '%s\n' "$teams" | grep -c . || true)
  if [[ $n -eq 1 ]]; then TEAM_ID=$teams; else
    die "set TEAM_ID (found $n teams: ${teams//$'\n'/ }). First sign in: Xcode → Settings → Accounts → + → Apple ID; then Manage Certificates → + → Apple Development"
  fi
fi
say "team $TEAM_ID, bundle id $BUNDLE_ID, Xcode $xcv"

if [[ ${SKIP_GO:-} != 1 || ! -d Frameworks/Tsbridge.xcframework ]]; then
  say "Go: Tsbridge.xcframework (gomobile bind, ios/arm64 + iossimulator/arm64)"
  ./build-xcframework.sh
fi

if [[ ${SKIP_TESTS:-} != 1 ]]; then
  say "PolyforgeCore tests (swift test)"
  (cd PolyforgeCore && swift test)
fi

say "xcodegen"
xcodegen generate --spec project.yml

if [[ -z ${DEVICE:-} ]]; then
  json=$(mktemp)
  xcrun devicectl list devices --json-output "$json" >/dev/null
  DEVICE=$(/usr/bin/python3 - "$json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
phones = [x for x in d.get("result", {}).get("devices", [])
          if x.get("hardwareProperties", {}).get("platform") == "iOS"
          and x.get("connectionProperties", {}).get("pairingState") == "paired"]
print(phones[0]["hardwareProperties"]["udid"] if len(phones) == 1 else "")
PY
)
  rm -f "$json"
  [[ -n $DEVICE || ${NO_INSTALL:-} == 1 ]] || die "connect exactly one iPhone by cable (unlock it, tap 「信任」), or set DEVICE=<UDID>; list: xcrun devicectl list devices"
fi

say "xcodebuild (Debug, signed automatically)"
dest="generic/platform=iOS"
[[ -n ${DEVICE:-} ]] && dest="id=$DEVICE"
xcodebuild -project Polyforge.xcodeproj -scheme Polyforge -configuration Debug -destination "$dest" \
  -derivedDataPath build/DerivedData -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM="$TEAM_ID" PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID" build
app=build/DerivedData/Build/Products/Debug-iphoneos/Polyforge.app
[[ -d $app ]] || die "no $app"
[[ ${NO_INSTALL:-} == 1 ]] && { say "built $app (not installed)"; exit 0; }

say "install on $DEVICE"
xcrun devicectl device install app --device "$DEVICE" "$app"
say "launch"
if ! xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID"; then
  cat <<'TXT'
The app is installed but iOS refused to start it. First run with a free Apple ID:
  iPhone 设置 → 通用 → VPN与设备管理 → 开发者 App → 你的 Apple ID → 信任
and Developer Mode must be on (设置 → 隐私与安全性 → 开发者模式 → 打开，重启). Then tap the Polyforge icon.
TXT
fi
say "done — the signature of a free Apple ID expires after 7 days: run this script again to renew"
