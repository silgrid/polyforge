#!/usr/bin/env bash
# test-station.sh (npm run test:station): the station-side suites of the release kit's core verification
# (tools/release/lib/steps/verify.sh: kiri-bundle, boot, launcher, channel, migrate, site), the same commands from
# apps/, the local-HTTP ones in a loopback-only network namespace (tools/netns-run.sh). They import node: built-ins
# only, but for kiri-bundle: bundle/package.mjs builds the station with esbuild from the workspaces (CONTRACT 附录 D),
# so it needs the root's npm ci; and for migrate: its harness test compares the scripts' encoding with the host's
# session import (service/import-v02-sessions.ts), whose imports reach the workspace packages, which a checkout runs
# from source (their "source" export condition, as the service's own tests do; there is no dist/).
# test-station.sh [SUITE...]: the suites named (kiri-bundle boot launcher channel migrate site), or all six; an unknown
# name exits 2 before any runs (a dev session's gates name the ones their per-check reuse leaves to run,
# tools/release/lib/item-hits.sh). Two lanes: launcher (the longest, its test files three at a time) in one, the others
# in order in the other; each suite's output is printed whole when it ends, headed by its name. TEST_STATION_JOBS=1, or
# a lane with nothing to run, runs them one after another in the order above with their output as it comes. Every
# suite asked for runs; the summary names each one's exit code and seconds in the order above, and the script exits 1
# when any failed. The two lanes share nothing: every launcher case runs in its own network and mount namespace with
# its own temporary directories (launcher/test/fixtures.mjs), the others' local HTTP in netns-run.sh's.
set -uo pipefail
tools=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$tools/../apps" || exit
netns=("$tools/netns-run.sh")
all=(kiri-bundle boot launcher channel migrate site)
for name; do
  [[ " ${all[*]} " == *" $name "* ]] || { echo "test-station.sh: unknown suite $name (${all[*]})" >&2; exit 2; }
done
wanted=" ${*:-${all[*]}} "
out=$(mktemp -d "${TMPDIR:-/tmp}/test-station-XXXXXX") || exit
lane=''
trap 'rm -rf "$out"' EXIT
# the launcher lane is a process group of its own (set -m): an interrupt or a gate's timeout ends it too
trap '[[ -z $lane ]] || kill -TERM -- "-$lane" 2> /dev/null; exit 130' INT TERM
together=0
[[ ${TEST_STATION_JOBS:-2} != 1 && $wanted == *' launcher '* && ${wanted// launcher / } == *[![:space:]]* ]] && together=1
suite() {   # suite NAME CMD...: CMD when NAME is asked for; "NAME RC SECONDS" into $out/results
  local name=$1 rc=0 began=$SECONDS
  shift
  [[ $wanted == *" $name "* ]] || return 0
  if (( together )); then
    "$@" > "$out/$name.log" 2>&1 || rc=$?
    { flock 9; printf '== test:station %s (exit %s, %ss)\n' "$name" "$rc" "$((SECONDS - began))"; cat "$out/$name.log"; } 9> "$out/print.lock"
  else
    echo "== test:station $name"
    "$@" || rc=$?
  fi
  echo "$name $rc $((SECONDS - began))" >> "$out/results"
}
before() {
  suite kiri-bundle "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs'
  suite boot bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs'
}
launcher() {
  suite launcher bash -c 'node --test --test-concurrency=3 workstation/launcher/test/*.test.mjs'
}
after() {
  suite channel "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh'
  suite migrate "${netns[@]}" bash -c 'node --conditions=source --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs'
  suite site "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh'
}
if (( together )); then
  set -m; launcher & lane=$!; set +m
  before; after
  wait "$lane"
else
  before; launcher; after
fi
echo '== test:station exit codes'
failed=0
for name in "${all[@]}"; do
  [[ $wanted == *" $name "* ]] || continue
  # a suite asked for with no result (its lane died) fails
  read -r _ rc secs < <(grep "^$name " "$out/results" 2> /dev/null) || { rc='?' secs='-'; }
  printf '%-12s %-3s %ss\n' "$name" "$rc" "$secs"
  [[ $rc == 0 ]] || failed=1
done
exit "$failed"
