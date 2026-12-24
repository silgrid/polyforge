# shellcheck shell=bash
# lib/rerun.sh: the red tests of a gate run, each rerun alone 20 times (lib/rerun.mjs) after every lane has ended.

# gate_rerun_failed COMMIT: every failed item of GATE_OUT/codes.tsv whose tests can be told apart. One whose red tests
# all pass every rerun is flaky: rc 0 and source `flaky` in codes.tsv, its tests in GATE_OUT/flaky.tsv
# ("item<TAB>test<TAB>commit<TAB>log"); another keeps its failure. Output in GATE_OUT/<item>.rerun.log.
gate_rerun_failed() {
  local commit=$1 item rc log iso name tests=$GATE_OUT/rerun.tests flaky=$GATE_OUT/flaky.tsv
  while IFS=$'\t' read -r item rc log _; do
    [[ $rc != 0 ]] || continue
    case $item in
      G0.go-units|G2.e2e-network|G8.service-test|G8.test-unit) iso=host ;;
      G2.e2e|G3.kill9|G6.entry|G8.test-browser|G8.unit-*) iso=netns ;;
      *) continue ;;
    esac
    say "  $item 红，单独复跑红的测试"
    if (
      [[ $item != G8.test-browser ]] || export PLAYWRIGHT_BROWSERS_PATH=${release_browsers:?}
      gate_isolate "$iso" "$GATE_NODE" "$GATE/lib/rerun.mjs" "$item" "$log" "$tests"
    ) > "$GATE_OUT/$item.rerun.log" 2>&1 < /dev/null; then
      while IFS= read -r name; do printf '%s\t%s\t%s\t%s\n' "$item" "$name" "$commit" "$log"; done < "$tests" >> "$flaky"
      say "  $item 偶发"
    else
      say "  $item 真红：$(tail -n 1 "$GATE_OUT/$item.rerun.log")"
    fi
  done < "$GATE_OUT/codes.tsv"
  [[ -s $flaky ]] || return 0
  awk -F '\t' -v OFS='\t' 'NR == FNR { flaky[$1] = 1; next } $1 in flaky { $2 = 0; $4 = "flaky" } { print }' \
    "$flaky" "$GATE_OUT/codes.tsv" > "$GATE_OUT/codes.tmp" && mv -f "$GATE_OUT/codes.tmp" "$GATE_OUT/codes.tsv"
}
