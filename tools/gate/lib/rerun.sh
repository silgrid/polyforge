# shellcheck shell=bash
# lib/rerun.sh: the red tests of a gate run, each rerun alone 20 times (lib/rerun.mjs) after every lane has ended.

# All reruns of a gate together, in seconds: a workflow step's one command has about 29 minutes, the gate takes 11.
GATE_RERUN_LIMIT=900

# gate_rerun_failed COMMIT: every failed item of GATE_OUT/codes.tsv whose tests can be told apart. One whose red tests
# all pass every rerun is flaky: rc 0 and source `flaky` in codes.tsv, its tests in GATE_OUT/flaky.tsv
# ("item<TAB>test<TAB>commit<TAB>log"); another keeps its failure, as does one not done within GATE_RERUN_LIMIT.
# Output in GATE_OUT/<item>.rerun.log.
gate_rerun_failed() {
  local commit=$1 until=$((SECONDS + GATE_RERUN_LIMIT)) item rc log iso name out tests=$GATE_OUT/rerun.tests flaky=$GATE_OUT/flaky.tsv
  while IFS=$'\t' read -r item rc log _; do
    [[ $rc != 0 ]] || continue
    case $item in
      G0.go-units|G2.e2e-network|G8.service-test|G8.test-unit) iso=host ;;
      G2.e2e|G3.kill9|G6.entry|G8.test-browser|G8.unit-*) iso=netns ;;
      *) continue ;;
    esac
    say "  $item 红，单独复跑红的测试"
    out=$GATE_OUT/$item.rerun.log
    if gate_rerun_item "$until" "$iso" "$item" "$log" "$tests" > "$out" 2>&1 < /dev/null; then
      while IFS= read -r name; do printf '%s\t%s\t%s\t%s\n' "$item" "$name" "$commit" "$log"; done < "$tests" >> "$flaky"
      say "  $item 偶发"
    else
      say "  $item 真红：$(tail -n 1 "$out")"
    fi
  done < "$GATE_OUT/codes.tsv"
  [[ -s $flaky ]] || return 0
  awk -F '\t' -v OFS='\t' 'NR == FNR { flaky[$1] = 1; next } $1 in flaky { $2 = 0; $4 = "flaky" } { print }' \
    "$flaky" "$GATE_OUT/codes.tsv" > "$GATE_OUT/codes.tmp" && mv -f "$GATE_OUT/codes.tmp" "$GATE_OUT/codes.tsv"
}

# gate_rerun_item UNTIL ISOLATION ITEM LOG TESTS: rerun.mjs on ITEM, its whole process tree ended when SECONDS reaches UNTIL.
gate_rerun_item() {
  local until=$1 iso=$2 run timer tree
  shift 2
  if (( SECONDS < until )); then
    (
      [[ $1 != G8.test-browser ]] || export PLAYWRIGHT_BROWSERS_PATH=${release_browsers:?}
      gate_isolate "$iso" "$GATE_NODE" "$GATE/lib/rerun.mjs" "$@"
    ) &
    run=$!
    sleep $((until - SECONDS)) &
    timer=$!
    wait -n "$run" "$timer"
    if ! kill -0 "$run" 2> /dev/null; then
      kill "$timer" 2> /dev/null
      wait "$run"
      return
    fi
    mapfile -t tree < <(gate_tree "$run")
    kill -KILL "${tree[@]}" 2> /dev/null
    wait "$run" 2> /dev/null
  fi
  echo "复跑没在 $((GATE_RERUN_LIMIT / 60)) 分钟内跑完"
  return 1
}
