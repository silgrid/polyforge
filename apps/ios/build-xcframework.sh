#!/usr/bin/env bash
# macOS + Xcode only. Builds Frameworks/Tsbridge.xcframework (gomobile bind of the shared tsbridge package plus the iOS
# overlay, plan-ios §2.3.2 / I3) for the iPhone (ios/arm64) and the Apple-silicon simulator (iossimulator/arm64), and
# App/Resources/licenses-go.json (the Go modules linked in, for 设置 → 关于 → 开源许可).
#   -tags ts_omit_logtail: never upload logs to log.tailscale.com (same as Android, A18).
#   -iosversion 18.0: the app's deployment target (plan-ios I2).
# gomobile/gobind come from the tool directives in tsbridge/go.mod (the pinned x/mobile with a current x/tools), so the
# Go toolchain is the only prerequisite (go.mod asks for go1.27.4; Go ≥ 1.21 fetches it automatically).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[[ $(uname -s) == Darwin ]] || { echo "build-xcframework.sh needs macOS with Xcode (gomobile: Apple targets build only on macOS)" >&2; exit 1; }
xcrun --sdk iphoneos --show-sdk-path >/dev/null || { echo "Xcode (not only the Command Line Tools) must be selected: sudo xcode-select -s /Applications/Xcode.app" >&2; exit 1; }
command -v go >/dev/null || { echo "Go is missing: brew install go" >&2; exit 1; }
STAGE=${STAGE:-${TMPDIR:-/tmp}/polyforge-tsbridge-ios}
"$here/scripts/stage-tsbridge.sh" "$STAGE/tsbridge"
mkdir -p "$here/Frameworks"
cd "$STAGE/tsbridge"
export GOFLAGS=-mod=mod
go install tool
gobin=$(go env GOPATH)/bin
export PATH=$gobin:$PATH
rm -rf "$here/Frameworks/Tsbridge.xcframework"
gomobile bind -target ios/arm64,iossimulator/arm64 -iosversion 18.0 -trimpath \
  -tags ts_omit_logtail -ldflags "-s -w" \
  -o "$here/Frameworks/Tsbridge.xcframework" .
# open-source license list of the linked Go modules (GOOS=ios, same tags); the tool needs its own sources
cp -R "$here/../android/tsbridge/tools" ./tools
go run ./tools/golicenses -goos ios -goarch arm64 -tags ts_omit_logtail . >"$here/App/Resources/licenses-go.json"
ls -d "$here/Frameworks/Tsbridge.xcframework"/*/
echo "Tsbridge.xcframework built"
