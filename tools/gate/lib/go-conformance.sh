#!/usr/bin/env bash
# An empty -run selection must not count as a conformance pass.
set -uo pipefail
out=$(mktemp)
trap 'rm -f "$out"' EXIT
GOWORK=off go test -count=1 -v -run '^TestAihubClientVectorsAreCurrent$' ./conformance/go/aihubcall > "$out" 2>&1
rc=$?
cat "$out"
(( rc == 0 )) || exit "$rc"
n=$(grep -c -E -- '^--- PASS: TestAihubClientVectorsAreCurrent' "$out")
if [ "$n" = 0 ] || ! grep -E '^ok[[:space:]]' "$out" | grep -q -v 'no tests to run'; then
  echo "go-conformance: no TestAihubClientVectorsAreCurrent ran"
  exit 1
fi
echo "go-conformance: $n tests"
