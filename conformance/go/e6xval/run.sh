#!/bin/sh
# run.sh — the G7 rig of polyforge#286 dev.29 E6: overlays g7_test.go.txt into ./test (go test -overlay; the tree is not
# touched) and runs TestE6G7ELD against ENGINE_UNDER_TEST (with eld.mjs imported, E6_ELD_OUT set by the test).
# Usage (in a network namespace): PF_UNDER_TEST=… AIHUB_UNDER_TEST=… FAKEPI_BIN=… ENGINE_UNDER_TEST=… E6_G7_OUT=<file>
# conformance/go/e6xval/run.sh. Exit status = go test's.
set -eu
repo=$(cd "$(dirname "$0")/../../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/e6g7-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
printf '{"Replace":{"%s":"%s"}}\n' "$repo/test/e6_g7_test.go" "$repo/conformance/go/e6xval/g7_test.go.txt" > "$tmp/overlay.json"
cd "$repo"
GOWORK=off go test -overlay "$tmp/overlay.json" -tags e6g7 ./test -run '^TestE6G7ELD$' -count=1 -v -timeout 10m
