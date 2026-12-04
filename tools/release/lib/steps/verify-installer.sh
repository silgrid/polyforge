#!/usr/bin/env bash
# verify-installer (full only): the installer's test with WORKSTATION_TEST_REAL_COMPOSE=1 (the offline Docker mock plus
# every configuration rendered by the local Compose CLI), on the snapshot. TMPDIR under W: this shell's /tmp is not
# the Docker daemon's.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

run mkdir -p "$W/tmp"
run_in "$W/source/workstation" "$L/installer-real-compose.log" \
  flock "$HEAVY_LOCK" env TMPDIR="$W/tmp" WORKSTATION_TEST_REAL_COMPOSE=1 bash ./test-install-workstation.sh
dry || grep '^PASS' "$L/installer-real-compose.log"
