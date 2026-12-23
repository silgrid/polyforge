#!/usr/bin/env bash
# test-unit.sh (npm run test:unit): every workspace's test:unit at once. The workspaces are the root package.json's
# that declare a test:unit script (npm query); test-unit.sh WORKSPACE... runs only those (their paths, as npm query
# names them; one that declares no test:unit exits 2 before any runs). Each one's output goes to its own log as it runs (the directory is
# printed first) and is printed whole when it ends, headed by its name. TEST_UNIT_SERIAL=1 or a machine with fewer
# than 8 CPUs runs them one after another, their output as it comes. Every workspace runs; the summary names each
# one's exit code and seconds, and the script exits 1 when any failed.
# An interrupt or a timeout (INT, TERM) ends every process the workspaces started and prints the output so far of the
# ones that had not ended, marked (interrupted); then exits 130 (INT) or 143 (TERM).
# Running at once is safe because the workspaces' tests share nothing: every temporary directory is a mkdtemp and a
# server listens on a port the system picks. A test that fixes a port or a path outside its own temporary directory
# breaks this.
set -uo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit
# A step session's TMPDIR can be a short symlink to a long capsule path: the workspaces get a short real directory
# instead, because tests compare their temporary paths with realpath and unix sockets have a path bound.
cleanup=()
trap '(( ${#cleanup[@]} == 0 )) || rm -rf "${cleanup[@]}"' EXIT
if [[ -L ${TMPDIR:-} ]]; then
  tmp=$(mktemp -d /tmp/pf-test-unit-XXXXXX) || exit 1
  export TMPDIR=$tmp
  cleanup+=("$tmp")
fi
mapfile -t all < <(npm query .workspace | node -e '
  let text = "";
  process.stdin.on("data", chunk => { text += chunk; }).on("end", () => {
    for (const w of JSON.parse(text)) if (w.scripts?.["test:unit"]) console.log(w.location);
  });')
(( ${#all[@]} )) || { echo 'test-unit.sh: no workspace declares test:unit' >&2; exit 1; }
for ws; do
  [[ " ${all[*]} " == *" $ws "* ]] || { echo "test-unit.sh: $ws is no workspace with a test:unit script (${all[*]})" >&2; exit 2; }
done
(( $# == 0 )) || all=("$@")
together=1
[[ ${TEST_UNIT_SERIAL:-0} == 1 || $(getconf _NPROCESSORS_ONLN) -lt 8 ]] && together=0
# The gate keeps the per-workspace logs and results beside the other items.
keep=${TEST_UNIT_OUTPUT:-}
unset TEST_UNIT_OUTPUT
if [[ -n $keep ]]; then
  out=$keep
  mkdir -p "$out" && : > "$out/results" || exit 1
else
  out=$(mktemp -d "${TMPDIR:-/tmp}/test-unit-XXXXXX") || exit
  cleanup+=("$out")
fi
(( together )) && echo "== test:unit: each workspace's output also goes to $out/<workspace>.log as it runs"
jobs=()
logname() { echo "${1//\//_}"; }
# shellcheck disable=SC2317  # tree and stop run from the INT/TERM traps
tree() {   # tree PID: PID and every process under it
  local child
  for child in $(pgrep -P "$1"); do tree "$child"; done
  echo "$1"
}
# shellcheck disable=SC2317
stop() {   # stop RC: end the workspaces' runs and all they started, print what the unfinished ones said so far, exit RC
  trap '' INT TERM
  local pids=() job ws
  for job in "${jobs[@]}"; do mapfile -t -O "${#pids[@]}" pids < <(tree "$job"); done
  if (( ${#pids[@]} )); then
    kill -TERM "${pids[@]}" 2> /dev/null
    sleep 1
    kill -KILL "${pids[@]}" 2> /dev/null
  fi
  for ws in "${all[@]}"; do
    [[ -f $out/$(logname "$ws").log ]] || continue
    grep -q "^$ws " "$out/results" 2> /dev/null && continue
    printf '== test:unit %s (interrupted)\n' "$ws"
    cat "$out/$(logname "$ws").log"
  done
  exit "$1"
}
trap 'stop 130' INT
trap 'stop 143' TERM
unit() {   # unit WS: WS's test:unit; "WS RC SECONDS" into $out/results
  local ws=$1 rc=0 began=$SECONDS log
  log=$out/$(logname "$1").log
  if (( together )) || [[ -n $keep ]]; then
    env -u NODE_ENV npm run test:unit -w "$ws" > "$log" 2>&1 < /dev/null || rc=$?
    { flock 9; printf '== test:unit %s (exit %s, %ss)\n' "$ws" "$rc" "$((SECONDS - began))"; cat "$log"; } 9> "$out/print.lock"
  else
    echo "== test:unit $ws"
    env -u NODE_ENV npm run test:unit -w "$ws" < /dev/null || rc=$?
  fi
  echo "$ws $rc $((SECONDS - began))" >> "$out/results"
}
# the runs go to the background and this script waits: a signal is handled at once, not after the run in progress
if (( together )); then
  for ws in "${all[@]}"; do unit "$ws" & jobs+=($!); done
else
  { for ws in "${all[@]}"; do unit "$ws"; done; } & jobs+=($!)
fi
wait
echo '== test:unit exit codes'
failed=0
for ws in "${all[@]}"; do
  # a workspace with no result (its run died) fails
  read -r _ rc secs < <(grep "^$ws " "$out/results" 2> /dev/null) || { rc='?' secs='-'; }
  printf '%-26s %-3s %ss\n' "$ws" "$rc" "$secs"
  [[ $rc == 0 ]] || failed=1
done
exit "$failed"
