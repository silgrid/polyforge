#!/usr/bin/env bash
# The binaries the e2e harness and the replays run, built from this tree into GATE_BIN.
set -euo pipefail
: "${GATE_BIN:?}" "${GATE_NODE:?}"
mkdir -p "$GATE_BIN"
"$GATE_NODE" apps/pf/scripts/build.mjs --outfile "$GATE_BIN/pf" --shebang "$GATE_NODE"
GOWORK=off go build -o "$GATE_BIN/" ./cmd/aihub ./test/fakepi
