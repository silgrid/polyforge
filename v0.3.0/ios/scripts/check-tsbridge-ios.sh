#!/usr/bin/env bash
# Mac-independent checks of the iPhone app's Go side (plan-ios §6.2), runnable on Linux:
#   1. FetchDirect tests (V/ios/tsbridge-ios) — loopback only; run this script under `unshare -n` with lo up on a
#      shared machine;
#   2. compile gate: the staged package (tsbridge + overlay) builds for GOOS=ios GOARCH=arm64 (compile only: linking
#      an iOS binary needs cgo + Xcode, plan-ios §6.2);
#   3. the Android build is unaffected: GOOS=android GOARCH=arm64 builds the same staged package (overlay excluded);
#   4. the open-source license list for the iOS build (golicenses, GOOS=ios) → App/Resources/licenses-go.json.
# Needs Go 1.27 (GOTOOLCHAIN=local with ~/.local/pf286-android-env.sh on the lane machine; on a Mac any Go ≥ 1.21
# downloads go1.27.4 by itself because of go.mod). Writes only to a temp dir and App/Resources/licenses-go.json.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/pf-ios-tsbridge.XXXXXX")
trap 'rm -rf "$work"' EXIT
"$here/scripts/stage-tsbridge.sh" "$work/tsbridge" --with-tests
cd "$work/tsbridge"
export GOFLAGS=-mod=mod
echo "== go vet (host) + FetchDirect tests"
go vet .
go test -count=1 -run 'FetchDirect' -v .
echo "== GOOS=ios GOARCH=arm64 compile gate"
GOOS=ios GOARCH=arm64 CGO_ENABLED=0 go build -tags ts_omit_logtail -o /dev/null .
echo "ios/arm64: ok"
echo "== GOOS=android GOARCH=arm64 compile (overlay excluded)"
GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build -tags ts_omit_logtail -o /dev/null .
if GOOS=android go list -f '{{join .GoFiles " "}}' -tags ts_omit_logtail . | grep -q fetch_direct; then
  echo "fetch_direct.go must not be part of the Android build" >&2; exit 1
fi
echo "android/arm64: ok (fetch_direct.go excluded)"
echo "== licenses (GOOS=ios)"
go run ./tools/golicenses -goos ios -goarch arm64 -tags ts_omit_logtail . >"$work/licenses-go.json"
mkdir -p "$here/App/Resources"
cp "$work/licenses-go.json" "$here/App/Resources/licenses-go.json"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(len(d["modules"]), "modules:", ", ".join(sorted({m["license"] for m in d["modules"]})))' "$here/App/Resources/licenses-go.json"
echo "all checks passed"
