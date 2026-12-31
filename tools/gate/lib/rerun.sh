# shellcheck shell=bash

# In seconds: a workflow step's one command has about 29 minutes, the gate takes 11.
GATE_RERUN_LIMIT=900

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

gate_reused_flaky() {
  local item g src
  while IFS= read -r item; do
    [[ -n $item ]] || continue
    if [[ -f $out/flaky.tsv ]] && awk -F '\t' -v it="$item" '$1 == it { found = 1 } END { exit !found }' "$out/flaky.tsv"; then
      continue
    fi
    g=${item%%.*}
    src=''
    if [[ -n ${GATE_REUSE_FROM[$g]:-} ]]; then
      src=$(basename "${GATE_REUSE_FROM[$g]}" .txt | cut -c1-12)
    elif [[ $item == G8.test-browser && -f $out/G8.verify.log ]]; then
      src=$(sed -n 's/.*其余取自 \([0-9a-f]\{1,\}\).*/\1/p' "$out/G8.verify.log" | head -n 1)
    fi
    say "偶发，复用自 ${src:-以前记录}：$item"
  done < <(awk -F '\t' '$4 == "flaky" { print $1 }' "${codes:?}")
}

gate_cleanup() {
  rm -rf -- "${out:?}"/g8/{source,desktop,precheck} "${out:?}"/e2e-*.shards "${out:?}"/{cache,bin,rerun-results}
  if [[ -f $out/flaky.tsv ]]; then
    if [[ -d $out/g8/verify ]]; then
      find "$out/g8/verify" -mindepth 1 -maxdepth 2 -type d \
        \( -name '*-vite' -o -name '*-vite-cache*' -o -name '*-vite-[0-9]*' \) \
        -prune -exec rm -rf -- {} +
    fi
  else
    rm -rf -- "$out/g8/verify/test-results"
  fi
}
