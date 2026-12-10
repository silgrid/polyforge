#!/usr/bin/env bash
# bins.sh: the binaries the e2e harness and the replays run, built from this tree into GATE_BIN: pf (bundled from
# packages/pf-cli, its shebang the real node), aihub and fakepi (go build; cmd/aihub embeds webui/dist, the prep
# group's webui item builds it first).
set -euo pipefail
: "${GATE_BIN:?}" "${GATE_NODE:?}"
mkdir -p "$GATE_BIN"
"$GATE_NODE" packages/pf-cli/scripts/build.mjs --outfile "$GATE_BIN/pf" --shebang "$GATE_NODE"
GOWORK=off go build -o "$GATE_BIN/" ./cmd/aihub ./test/fakepi
