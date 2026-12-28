#!/usr/bin/env bash
# test-station.sh [SUITE...] (npm run test:station): bundle, segfetch and site, the same commands as the release kit's verify
# (tools/release/lib/verify-items.sh). An output is printed whole when its suite ends. TEST_STATION_SERIAL=1 or fewer than 8 CPUs
# runs them one after another. bundle needs the root's npm ci: package.mjs builds the station with esbuild from the workspaces.
# The lanes stay in this script's process group, so a group-wide SIGKILL (timeout -s KILL) ends them too.
# Running at once is safe because the suites share nothing: HTTP is served in a namespace of its own or on a port the system
# picks, and every temporary directory is a mkdtemp. A test that fixes a port or a path elsewhere breaks this.
set -uo pipefail
tools=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$tools/../apps" || exit
netns=("$tools/netns-run.sh")
all=(bundle segfetch site)
for name; do
  [[ " ${all[*]} " == *" $name "* ]] || { echo "test-station.sh: unknown suite $name (${all[*]})" >&2; exit 2; }
done
wanted=" ${*:-${all[*]}} "
busy=0
[[ $wanted == *' segfetch '* ]] && busy=$((busy + 1))
[[ $wanted =~ \ (bundle|site)\  ]] && busy=$((busy + 1))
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
  suite bundle "${netns[@]}" bash -c 'node --test station/bundle/*.test.mjs'
}
segfetch() {
  suite segfetch "${netns[@]}" bash -c 'site/test/segfetch.test.sh'
}
after() {
  suite site "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh && SITE_CADDYFILE=../tools/release/vm/files/Caddyfile.tmpl node site/test/smoke.mjs'
}
# the lanes run in the background and this script waits: a signal is handled at once, not after the suite running
if (( together )); then
  segfetch & lanes+=($!)
  { before; after; } & lanes+=($!)
else
  { before; segfetch; after; } & lanes+=($!)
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
