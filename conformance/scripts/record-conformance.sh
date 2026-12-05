#!/bin/sh
# record-conformance.sh — re-record the black-box goldens under
# conformance/golden/ that the test/ package's TestConformance* tests hold
# a pf under test to (polyforge#286 PFTS plan-test R3 and the G2 workflow
# goldens): run with the pf named by PF_UNDER_TEST (test/engine_host_test.go)
# — the goldens are dev.28's, so the pinned dev.28 binary
# (conformance/scripts/fetch-pinned.py); unset, the suite's default is this
# tree's TS pf, which re-records the TS behavior instead. Writes
# MANIFEST-blackbox.json naming what was recorded.
#
#   sh conformance/scripts/record-conformance.sh
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
export GOWORK=off
PF_WRITE_CONFORMANCE=1 go test -count=1 -run '^TestConformance' ./test/
commit=$(git rev-parse HEAD)
pf=${PF_UNDER_TEST:-"this tree's TS pf at $commit"}
cat >"$root/conformance/golden/MANIFEST-blackbox.json" <<JSON
{
  "recording": "black-box goldens (test/conformance_*_test.go)",
  "commit": "$commit",
  "describe": "$(git describe --tags --always 2>/dev/null || echo "$commit")",
  "pf_under_test": "$pf",
  "command": "PF_WRITE_CONFORMANCE=1 go test -count=1 -run '^TestConformance' ./test/"
}
JSON
echo "recorded the black-box goldens at $commit"
