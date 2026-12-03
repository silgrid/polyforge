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
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$root/conformance/golden/cli-unit
cd "$root"
export GOWORK=off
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
  "command": "PF_RECORD_DIR=conformance/golden/cli-unit go test -count=1 ./internal/polyforge/cli/",
  "format": "internal/polyforge/cli/record_test.go (file comment)",
  "files": $files
}
JSON
echo "recorded $files test files at $commit into $out"
