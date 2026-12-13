#!/usr/bin/env bash
# e2e.sh dev|network|list <suite dir>: the Go acceptance harness (test/e2e-parallel.sh) against this tree's binaries
# (GATE_BIN).
#   dev       every test, the development entry (this tree's TS station from source), the harness's E2E_JOBS; the two
#             tests that read the live npm registry and vuln.go.dev left to `network`
#   network   those two, outside the network namespace
#   list D    the names of test/suites/D/ (one empty file per test) against the release entry, one at a time; a pass
#             must have run every listed name (a deleted name matches nothing and drops out silently)
# The release entry is the workstation service from source with its in-process engine, a direct argv (the harness
# knows the engine process by its last element, src.ts); station-env.mjs gives each station process a free port.
set -uo pipefail
: "${GATE_BIN:?}" "${GATE_OUT:?}" "${GATE_NODE:?}"
net='^(TestDependencyAuditRequiresExemptionForFindings|TestDependencyAuditDistinguishesMissingToolFromUnreachableSource)$'
mode=${1:-}
env=(XDG_CACHE_HOME="$GATE_OUT/cache" PF_UNDER_TEST="$GATE_BIN/pf" FAKEPI_BIN="$GATE_BIN/fakepi" AIHUB_UNDER_TEST="$GATE_BIN/aihub" GOWORK=off)
case $mode in
  dev) exec env "${env[@]}" E2E_LOGS="$GATE_OUT/e2e-dev.d" E2E_SKIP="$net" sh test/e2e-parallel.sh ;;
  network) exec env "${env[@]}" E2E_JOBS=2 E2E_LOGS="$GATE_OUT/e2e-network.d" E2E_RUN="$net" sh test/e2e-parallel.sh ;;
  list)
    dir=test/suites/${2:?usage: e2e.sh list <suite dir>}
    names=$(find "$dir" -mindepth 1 -maxdepth 1 -type f -printf '%f\n' | LC_ALL=C sort)
    want=$(grep -c . <<< "$names")
    ws=$GATE_OUT/station-workspace-${2%.d}
    mkdir -p "$ws"
    engine="ts /usr/bin/env PF_STATION_PASSWORD=gate-station PF_STATION_WORKSPACE=$ws $GATE_NODE --import $PWD/tools/gate/lib/station-env.mjs --conditions=source $PWD/apps/station/src/src.ts"
    log=$GATE_OUT/e2e-${2%.d}.out
    env "${env[@]}" E2E_JOBS=1 E2E_LOGS="$GATE_OUT/e2e-${2%.d}.d" E2E_RUN="^($(paste -sd'|' <<< "$names"))\$" ENGINE_UNDER_TEST="$engine" \
      sh test/e2e-parallel.sh > "$log" 2>&1
    rc=$?
    cat "$log"
    (( rc == 0 )) || exit "$rc"
    got=$(grep -E '^ok[[:space:]]+e2e' "$log" | tail -n 1 | sed -En 's/^ok[[:space:]]+e2e[[:space:]]+([0-9]+) tests.*/\1/p')
    [ "$got" = "$want" ] || { echo "e2e.sh: $dir lists $want tests, the run ran ${got:-?}"; exit 1; }
    echo "e2e.sh: $dir: all $want ran" ;;
  *) echo 'usage: e2e.sh dev|network|list <suite dir>' >&2; exit 2 ;;
esac
