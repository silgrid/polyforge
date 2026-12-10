#!/usr/bin/env bash
# go-conformance.sh: the Go conformance tests against this tree's prebuilt binaries (GATE_BIN). `go test -run` that
# matches nothing exits 0 with "[no tests to run]": a pass needs a plain ok line and at least one top-level
# TestConformance pass.
set -uo pipefail
out=$(mktemp)
trap 'rm -f "$out"' EXIT
GOWORK=off PFV1_PREBUILT_BINS="$GATE_BIN" go test -count=1 -v -run '^TestConformance' ./test/ > "$out" 2>&1
rc=$?
cat "$out"
(( rc == 0 )) || exit "$rc"
n=$(grep -c -E -- '^--- PASS: TestConformance' "$out")
if [ "$n" = 0 ] || ! grep -E '^ok[[:space:]]' "$out" | grep -q -v 'no tests to run'; then
  echo "go-conformance: no TestConformance ran"
  exit 1
fi
echo "go-conformance: $n tests"
