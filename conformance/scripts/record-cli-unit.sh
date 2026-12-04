#!/bin/sh
# record-cli-unit.sh — re-record conformance/golden/cli-unit/ (polyforge#286
# PFTS plan-test R2): every pf run of the Go CLI package's unit tests and
# the fake daemon / fake aihub exchanges it made, one <Test>.jsonl per
# top-level test (format: internal/polyforge/cli/record_test.go), plus
# MANIFEST.json naming the commit recorded. Run from a clean tree at the
# commit to record (the dev.28 release tag for the final recording):
#
#   sh conformance/scripts/record-cli-unit.sh
#
# It needs the Go source of pf (internal/polyforge/cli): dev.28 is the last
# tree that has it.
#
# The cli package links webui, whose //go:embed all:dist needs the console's
# frontend build (webui/dist, never tracked). The recording does not depend
# on the console, so the script builds the package with a go -overlay that
# supplies a placeholder webui/dist/index.html (the same one whether or not
# a frontend build exists): a recording needs nothing beyond this script.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$root/conformance/golden/cli-unit
cd "$root"
export GOWORK=off
case $root in
*'"'* | *'\'*)
	echo "record-cli-unit: the checkout path $root cannot go into the overlay JSON" >&2
	exit 2
	;;
esac
ovl=$(mktemp -d "${TMPDIR:-/tmp}/record-cli-unit.XXXXXX")
trap 'rm -rf "$ovl"' EXIT
printf '<!doctype html><title>pf</title>\n' >"$ovl/index.html"
printf '{"Replace":{"%s/webui/dist/index.html":"%s/index.html"}}\n' "$root" "$ovl" >"$ovl/overlay.json"
export GOFLAGS="${GOFLAGS:+$GOFLAGS }-overlay=$ovl/overlay.json"
rm -rf "$out"
mkdir -p "$out"
PF_RECORD_DIR=$out go test -count=1 ./internal/polyforge/cli/
commit=$(git rev-parse HEAD)
dirty=$(git status --porcelain -- internal cmd go.mod go.sum | wc -l | tr -d ' ')
files=$(find "$out" -name '*.jsonl' | wc -l | tr -d ' ')
cat >"$out/MANIFEST.json" <<JSON
{
  "recording": "cli-unit (PFTS plan-test R2)",
  "commit": "$commit",
  "describe": "$(git describe --tags --always 2>/dev/null || echo "$commit")",
  "source_dirty_paths": $dirty,
  "go": "$(go env GOVERSION)",
  "command": "sh conformance/scripts/record-cli-unit.sh (PF_RECORD_DIR=conformance/golden/cli-unit go test -count=1 ./internal/polyforge/cli/, GOWORK=off, a go -overlay supplying a placeholder webui/dist/index.html)",
  "format": "internal/polyforge/cli/record_test.go (file comment)",
  "files": $files
}
JSON
echo "recorded $files test files at $commit into $out"
