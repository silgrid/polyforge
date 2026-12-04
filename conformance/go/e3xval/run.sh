#!/bin/sh
# run.sh — the Go oracle of the TS watch face's goldens (polyforge#286 dev.29 E3). Overlays golden_test.go.txt into
# internal/polyforge/daemon (go test -overlay; the Go tree is not touched) and runs TestE3Golden against
# conformance/tables/e3-golden/. `run.sh` checks the committed goldens against Go; `run.sh --write` regenerates the
# fixture and the goldens from Go. Exit status = go test's.
set -eu
repo=$(cd "$(dirname "$0")/../../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/e3xval-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
# the embedded web UI is a build artifact (webui/dist): a placeholder lets the package compile (A1 S10)
printf '<!doctype html>\n' > "$tmp/index.html"
printf '{"Replace":{"%s":"%s","%s":"%s"}}\n' \
  "$repo/internal/polyforge/daemon/e3_golden_test.go" "$repo/conformance/go/e3xval/golden_test.go.txt" \
  "$repo/webui/dist/index.html" "$tmp/index.html" > "$tmp/overlay.json"
write=0
[ "${1:-}" = "--write" ] && write=1
cd "$repo"
E3_GOLDEN_DIR="$repo/conformance/tables/e3-golden" E3_GOLDEN_WRITE=$write GOWORK=off \
  go test -overlay "$tmp/overlay.json" ./internal/polyforge/daemon -run '^TestE3Golden$' -count=1 -v
