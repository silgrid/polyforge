#!/usr/bin/env bash
# test-station.sh (npm run test:station): the station-side suites of the release kit's core verification
# (tools/release/lib/steps/verify.sh: kiri-bundle, boot, launcher, channel, migrate, site), the same commands from
# apps/, the local-HTTP ones in a loopback-only network namespace (tools/netns-run.sh). They import node: built-ins
# only, but for kiri-bundle: bundle/package.mjs builds the station with esbuild from the workspaces (CONTRACT 附录 D),
# so it needs the root's npm ci; and for migrate: its harness test compares the scripts' encoding with the host's
# session import (service/import-v02-sessions.ts), whose imports reach the workspace packages, which a checkout runs
# from source (their "source" export condition, as the service's own tests do; there is no dist/).
# test-station.sh [SUITE...]: the suites named (kiri-bundle boot launcher channel migrate site), or all six; an unknown
# name exits 2 before any runs. Three lanes: launcher and channel (the two longest) each in one, the other four in
# order in the third; each suite's output goes to its own log as it runs (the directory is printed first) and is
# printed whole when the suite ends, headed by its name. TEST_STATION_SERIAL=1, a machine with fewer than 8 CPUs, or
# only one lane with anything to run, runs them one after another in the order above with their output as it comes.
# Launcher runs its test files six at a time on 8 CPUs or more, one at a time below; channel runs segfetch.sh's cases
# under dash and bash at once (channel/test/run-tests.sh). Both are the same commands as the release verify's
# (lib/verify-items.sh). Every suite asked for runs; the summary names each one's exit code and seconds in the order
# above, and the script exits 1 when any failed.
# An interrupt or a timeout (INT, TERM) ends every lane, every process they started, and prints the output so far of
# the suites that had not ended, marked (interrupted); then exits 130 (INT) or 143 (TERM). The lanes stay in this
# script's process group, so a group-wide SIGKILL (timeout -s KILL) ends them too; it runs no trap, so the logs of that
# run stay in the directory printed first.
# Running at once is safe because the suites and launcher's test files share nothing: a case that serves HTTP does so
# in a namespace of its own (launcher's hubRun and release.test, segfetch's TLS case, netns-run.sh for the others) or
# on a port the system picks (listen 0: cli, units, segfetch); every temporary directory is a mkdtemp. A test that
# fixes a port or a path outside its own temporary directory breaks this.
set -uo pipefail
tools=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$tools/../apps" || exit
netns=("$tools/netns-run.sh")
all=(kiri-bundle boot launcher channel migrate site)
for name; do
  [[ " ${all[*]} " == *" $name "* ]] || { echo "test-station.sh: unknown suite $name (${all[*]})" >&2; exit 2; }
done
wanted=" ${*:-${all[*]}} "
busy=0
[[ $wanted == *' launcher '* ]] && busy=$((busy + 1))
[[ $wanted == *' channel '* ]] && busy=$((busy + 1))
[[ $wanted =~ \ (kiri-bundle|boot|migrate|site)\  ]] && busy=$((busy + 1))
together=0
[[ ${TEST_STATION_SERIAL:-0} != 1 && $(getconf _NPROCESSORS_ONLN) -ge 8 ]] && (( busy > 1 )) && together=1
out=$(mktemp -d "${TMPDIR:-/tmp}/test-station-XXXXXX") || exit
(( together )) && echo "== test:station: each suite's output also goes to $out/<suite>.log as it runs"
lanes=()
# shellcheck disable=SC2317  # tree and stop run from the INT/TERM traps
tree() {   # tree PID: PID and every process under it
  local child
  for child in $(pgrep -P "$1"); do tree "$child"; done
  echo "$1"
}
# shellcheck disable=SC2317
stop() {   # stop RC: end the lanes and all they started, print what the unfinished suites said so far, exit RC
  trap '' INT TERM
  local pids=() lane log name
  for lane in "${lanes[@]}"; do mapfile -t -O "${#pids[@]}" pids < <(tree "$lane"); done
  if (( ${#pids[@]} )); then
    kill -TERM "${pids[@]}" 2> /dev/null
    sleep 1
    kill -KILL "${pids[@]}" 2> /dev/null
  fi
  for log in "$out"/*.log; do
    [[ -f $log ]] || continue
    name=${log##*/} name=${name%.log}
    grep -q "^$name " "$out/results" 2> /dev/null && continue
    printf '== test:station %s (interrupted)\n' "$name"
    cat "$log"
  done
  rm -rf "$out"
  exit "$1"
}
trap 'rm -rf "$out"' EXIT
trap 'stop 130' INT
trap 'stop 143' TERM
suite() {   # suite NAME CMD...: CMD when NAME is asked for; "NAME RC SECONDS" into $out/results
  local name=$1 rc=0 began=$SECONDS
  shift
  [[ $wanted == *" $name "* ]] || return 0
  if (( together )); then
    "$@" > "$out/$name.log" 2>&1 < /dev/null || rc=$?
    { flock 9; printf '== test:station %s (exit %s, %ss)\n' "$name" "$rc" "$((SECONDS - began))"; cat "$out/$name.log"; } 9> "$out/print.lock"
  else
    echo "== test:station $name"
    "$@" < /dev/null || rc=$?
  fi
  echo "$name $rc $((SECONDS - began))" >> "$out/results"
}
before() {
  suite kiri-bundle "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs'
  suite boot bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs'
}
launcher() {
  # shellcheck disable=SC2016  # the inner bash works out the concurrency (6 on 8 CPUs or more, else 1)
  suite launcher bash -c 'node --test --test-concurrency=$(( $(getconf _NPROCESSORS_ONLN) < 8 ? 1 : 6 )) workstation/launcher/test/*.test.mjs'
}
channel() {
  suite channel "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh'
}
after() {
  suite migrate "${netns[@]}" bash -c 'node --conditions=source --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs'
  suite site "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh && site/test/install-linux.test.sh'
}
# the lanes run in the background and this script waits: a signal is handled at once, not after the suite running
if (( together )); then
  launcher & lanes+=($!)
  channel & lanes+=($!)
  { before; after; } & lanes+=($!)
else
  { before; launcher; channel; after; } & lanes+=($!)
fi
wait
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
