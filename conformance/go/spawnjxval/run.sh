#!/bin/sh
# run.sh — the SPAWNJ rig of polyforge#286 dev.29: runs TestV3DriverLifecycleProductionArgv against ENGINE_UNDER_TEST
# with delay.mjs imported into every node process (inert unless SPAWNJ_DELAY is set; it acts only on the station's
# step derivations), so the window between review's step_start and its spawn-journal line is wide on purpose.
# Usage (in a network namespace): PF_UNDER_TEST=… AIHUB_UNDER_TEST=… FAKEPI_BIN=… ENGINE_UNDER_TEST=…
# SPAWNJ_DELAY=pre:2:1500|post:2:1500 [SPAWNJ_DELAY_LOG=<file>] conformance/go/spawnjxval/run.sh.
# Ordinal 2 is review's first dispatch (1 is fix). Exit status = go test's: green only when the scenario kills the
# station after review's derivation is journaled, whatever the window's width.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
: "${SPAWNJ_DELAY:?SPAWNJ_DELAY=pre|post:<nth>:<ms> is required}"
export SPAWNJ_DELAY
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--import=$here/delay.mjs"
export NODE_OPTIONS
cd "$repo"
GOWORK=off go test ./test -run '^TestV3DriverLifecycleProductionArgv$' -count=1 -v -timeout 10m
