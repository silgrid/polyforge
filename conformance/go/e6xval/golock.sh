#!/bin/sh
# golock.sh — the cross-implementation data-dir lock check of polyforge#286 dev.29 E6 (plan-test §3 G7, T1 G4): builds
# this tree's Go pf (its cellcfg/hostlock.go and daemon lock code are dev.28's: `git diff src/v0.3.0-dev.28 --
# internal/polyforge/cellcfg/hostlock.go internal/polyforge/daemon` is empty for them) with a placeholder webui
# (go build -overlay; the tree is not touched) and runs packages/pf-station/test/engine/golock.test.ts with it.
# Run it in a network namespace: tools/netns-run.sh conformance/go/e6xval/golock.sh. Exit status = the test's.
set -eu
repo=$(cd "$(dirname "$0")/../../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/e6golock-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
printf '<!doctype html>\n' > "$tmp/index.html"
printf '{"Replace":{"%s":"%s"}}\n' "$repo/webui/dist/index.html" "$tmp/index.html" > "$tmp/overlay.json"
cd "$repo"
GOWORK=off go build -overlay "$tmp/overlay.json" -o "$tmp/pf" ./cmd/pf
cd packages/pf-station
E6_GO_PF="$tmp/pf" env -u NODE_ENV node --conditions=source --test test/engine/golock.test.ts
