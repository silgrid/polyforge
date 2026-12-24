#!/usr/bin/env bash
# e2e.sh dev|network|list <suite>|rerun dev|network|<suite> <test>: the Go acceptance harness
# (test/e2e-parallel.sh) against this tree's binaries (GATE_BIN).
#   dev       every test that runs nowhere else, the development entry (this tree's TS station from source), the
#             harness's E2E_JOBS; the two tests that read the live npm registry and vuln.go.dev left to `network`, the
#             tests of a suite to `list`, the documentation tests Q.docs-pins runs to it; the harness's durations are
#             kept for later gates in $GATE_RECORDS/e2e-durations when the run ends
#   network   those two, outside the network namespace
#   list S    the tests marked `// suite: S` on their func line (kill9: crash recovery; entry: what an agent may not
#             do) against the release entry, in six parallel lanes, each its own workspace, logs and durations cache;
#             the split is balanced by the durations kept across gates in $GATE_RECORDS/e2e-durations, read directly
#             (replaced as a whole by mv; list never copies or writes it), the names it does not know dealt evenly
#   rerun M T one test T alone, against the entry its run M (dev, network or a suite) has
# A suite without a marked test fails the run.
# The release entry is the workstation service from source with its in-process engine, a direct argv (the harness
# knows the engine process by its last element, src.ts); station-env.mjs gives each station process a free port.
set -uo pipefail
: "${GATE_BIN:?}" "${GATE_OUT:?}" "${GATE_NODE:?}" "${GATE_RECORDS:?}"
net='^(TestDependencyAuditRequiresExemptionForFindings|TestDependencyAuditDistinguishesMissingToolFromUnreachableSource)$'
mode=${1:-}
# The top-level tests whose func line matches an extended regexp, one name per line.
tests() { grep -hE "^func Test[A-Za-z0-9_]*\(.*$1" test/*_test.go | sed -E 's/^func ([A-Za-z0-9_]+).*/\1/' | LC_ALL=C sort; }
suite_tests() { tests "// suite: $1\$" | grep . || { echo "e2e.sh: no test is marked // suite: $1" >&2; return 1; }; }
# The tests Q.docs-pins runs, by its own -run and -skip.
docs_pins() {
  local row run skip
  row=$(awk -F'\t' '$1 == "item" && $2 == "Q" && $3 == "docs-pins" { print $6 }' tools/gate/groups.tsv)
  run=$(sed -En "s/.*-run '([^']*)'.*/\1/p" <<< "$row")
  skip=$(sed -En "s/.*-skip '([^']*)'.*/\1/p" <<< "$row")
  [[ -n $run ]] || { echo 'e2e.sh: Q.docs-pins names no tests' >&2; return 1; }
  tests '' | grep -E "$run" | grep -Ev "${skip:-^$}"
}
env=(XDG_CACHE_HOME="$GATE_OUT/cache" PF_UNDER_TEST="$GATE_BIN/pf" FAKEPI_BIN="$GATE_BIN/fakepi" AIHUB_UNDER_TEST="$GATE_BIN/aihub" GOWORK=off)
durations=$GATE_RECORDS/e2e-durations
cache=$GATE_OUT/cache/polyforge/e2e-durations
# Seed the dev harness cache from the durations kept across gates, if any.
load_durations() {
  [[ -f $durations ]] || return 0
  mkdir -p "$(dirname "$cache")"
  cp "$durations" "$cache"
}
# Keep this run's measured durations, atomically via a temp file in the records directory.
save_durations() {
  [[ -f $cache ]] || return 0
  mkdir -p "$GATE_RECORDS"
  local tmp
  tmp=$(mktemp "$GATE_RECORDS/.e2e-durations.XXXXXX") || return 1
  if cp "$cache" "$tmp" && mv -f "$tmp" "$durations"; then return 0; fi
  rm -f "$tmp"
  return 1
}
# release_entry WORKSPACE: the release entry, serving WORKSPACE.
release_entry() {
  mkdir -p "$1"
  echo "ts /usr/bin/env PF_STATION_PASSWORD=gate-station PF_STATION_WORKSPACE=$1 $GATE_NODE --import $PWD/tools/gate/lib/station-env.mjs --conditions=source $PWD/apps/station/src/src.ts"
}
case $mode in
  dev)
    elsewhere=$(suite_tests kill9 && suite_tests entry && docs_pins) || exit 1
    load_durations
    rc=0
    env "${env[@]}" E2E_LOGS="$GATE_OUT/e2e-dev.d" E2E_SKIP="$net|^($(paste -sd'|' <<< "$elsewhere"))\$" sh test/e2e-parallel.sh || rc=$?
    save_durations || echo "e2e.sh: could not keep durations in $durations" >&2
    exit "$rc" ;;
  network) exec env "${env[@]}" E2E_JOBS=2 E2E_LOGS="$GATE_OUT/e2e-network.d" E2E_RUN="$net" sh test/e2e-parallel.sh ;;
  list)
    suite=${2:?usage: e2e.sh list <suite>}
    names=$(suite_tests "$suite") || exit 1
    want=$(grep -c . <<< "$names")
    lanes=6; (( want < lanes )) && lanes=$want
    known=$durations
    durs=(); [[ -f $known ]] && durs=("$known")
    shards=$GATE_OUT/e2e-$suite.shards
    rm -rf "$shards"; mkdir -p "$shards"
    # deal every name to the lightest lane, the ones the cache timed first (a station of one lane never shares a
    # workspace, a log or a port with another: station-env.mjs gives each process its own)
    awk -v n="$lanes" -v out="$shards" '
      FNR == NR { nm[++m] = $1; next }
      { d[$1] = $2 }
      END {
        for (i = 1; i <= m; i++) { name[i] = nm[i]; c[i] = (nm[i] in d) ? d[nm[i]] : 1 }
        for (i = 2; i <= m; i++) { a = c[i]; b = name[i]; for (j = i - 1; j >= 1 && c[j] < a; j--) { c[j+1] = c[j]; name[j+1] = name[j] } c[j+1] = a; name[j+1] = b }
        for (i = 1; i <= m; i++) {
          best = 1; for (l = 2; l <= n; l++) if (sum[l] < sum[best]) best = l
          sum[best] += c[i]; print name[i] > sprintf("%s/%d", out, best)
        }
      }' <(printf '%s\n' "$names") "${durs[@]}"
    run_lane() {
      local i=$1
      env "${env[@]}" XDG_CACHE_HOME="$shards/$i.cache" E2E_JOBS=1 E2E_LOGS="$GATE_OUT/e2e-$suite.lane$i.d" \
        E2E_RUN="^($(paste -sd'|' < "$shards/$i"))\$" ENGINE_UNDER_TEST="$(release_entry "$GATE_OUT/station-workspace-$suite.$i")" \
        sh test/e2e-parallel.sh > "$GATE_OUT/e2e-$suite.lane$i.out" 2>&1
    }
    pids=()
    for i in $(seq 1 "$lanes"); do
      [[ -s $shards/$i ]] || continue
      run_lane "$i" & pids+=("$!")
    done
    fail=0
    for pid in "${pids[@]}"; do wait "$pid" || fail=1; done
    got=0
    for i in $(seq 1 "$lanes"); do
      [[ -s $shards/$i ]] || continue
      log=$GATE_OUT/e2e-$suite.lane$i.out
      if (( fail )); then cat "$log"; continue; fi
      n=$(grep -E '^ok[[:space:]]+e2e' "$log" | tail -n 1 | sed -En 's/^ok[[:space:]]+e2e[[:space:]]+([0-9]+) tests.*/\1/p')
      got=$((got + ${n:-0}))
    done
    (( fail )) && exit 1
    [ "$got" = "$want" ] || { echo "e2e.sh: $suite has $want tests, the lanes ran ${got:-?}"; exit 1; }
    echo "e2e.sh: $suite: all $want ran ($lanes lanes)" ;;
  rerun)
    of=${2:?usage: e2e.sh rerun <run> <test>} name=${3:?usage: e2e.sh rerun <run> <test>}
    [[ $of == dev || $of == network ]] || env+=(ENGINE_UNDER_TEST="$(release_entry "$GATE_OUT/station-workspace-$of.0")")
    exec env "${env[@]}" E2E_JOBS=1 E2E_RUN="^$name\$" sh test/e2e-parallel.sh ;;
  *) echo 'usage: e2e.sh dev|network|list <suite>|rerun <run> <test>' >&2; exit 2 ;;
esac
