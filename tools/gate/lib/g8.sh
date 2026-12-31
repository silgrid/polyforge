#!/usr/bin/env bash
set -uo pipefail
: "${GATE_OUT:?}" "${GATE_ITEMS:?}"
# this run's own heavy lock: the release's would queue the gate behind any release on the machine
export RELEASE_HEAVY_LOCK=${RELEASE_HEAVY_LOCK:-$GATE_OUT/heavy.lock}
export VERIFY_PARALLEL_MAX_LOAD=${VERIFY_PARALLEL_MAX_LOAD:-$(( $(nproc) * 3 / 2 ))}
# in that fallback Playwright would count the CPUs the other lanes leave idle, and take one worker
export VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-16}
late_override=${CLIENT_BROWSER_LATE_AFTER+x}
late_preset=${CLIENT_BROWSER_LATE_AFTER-}
export CLIENT_BROWSER_LATE_AFTER="$GATE_OUT/results/.lane.g2:$GATE_OUT/results/.lane.g365"
if [[ ${GATE_BROWSER_LATE_LANES+x} ]]; then
  late=''
  if [[ $GATE_BROWSER_LATE_LANES != none ]]; then
    for lane in ${GATE_BROWSER_LATE_LANES//[:,]/ }; do
      late+="${late:+:}$GATE_OUT/results/.lane.$lane"
    done
  fi
  export CLIENT_BROWSER_LATE_AFTER="$late"
elif [[ -n $late_override ]]; then
  export CLIENT_BROWSER_LATE_AFTER="$late_preset"
fi
# shellcheck source=../../release/lib/env-settings.sh
. tools/release/lib/env-settings.sh
# shellcheck source=../../release/lib/common.sh
. tools/release/lib/common.sh
# shellcheck source=browser-part.sh
. tools/gate/lib/browser-part.sh
commit=$(git rev-parse HEAD) || exit 1
g=$GATE_OUT/g8
rm -rf "$g" && mkdir -p "$g/source" "$g/verify" || exit 1
item() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${4:-run}" >> "$GATE_ITEMS"; }
snapshot() {
  git archive --format=tar "$commit" | tar -x -C "$g/source" || return 1
  snapshot_deps "$g/source" "$g/deps" || return 1
  (cd "$g/source/apps/desktop" && npm run build)
}
if snapshot > "$g/snapshot.log" 2>&1; then item snapshot 0 "$g/snapshot.log"; else item snapshot 1 "$g/snapshot.log"; exit 0; fi
bash tools/release/precheck.sh --product-root "$g/source/apps" --client-out "$g/source/apps/desktop/out" --work "$g/precheck" \
  > "$g/precheck.log" 2>&1
item precheck $? "$g/precheck.log"
VERIFY_OUT=$g/verify
: > "$VERIFY_OUT/exit-codes.tsv"
verify_plan "$commit" "$g/source" "$g/plan.tsv"
verify_plan_apply "$g/plan.tsv"
browser=run
if [[ " ${VERIFY_TO_RUN[*]} " == *' test-browser '* ]] && specs=$(browser_specs "$commit" | sort -u) && [[ -n $specs ]]; then
  VERIFY_BROWSER_SPECS=${specs//$'\n'/ }
  browser=$(browser_from)
  echo "test-browser 只跑 $(wc -l <<< "$specs") 个文件：$VERIFY_BROWSER_SPECS（其余取自 $(sed -n 's/^commit\t//p' "$VERIFY_LAST" | cut -c1-12)）"
fi
(( ${#VERIFY_TO_RUN[@]} == 0 )) || verify_items_run "$g/source" "$g" "${VERIFY_TO_RUN[@]}"
for name in "${VERIFY_ITEMS[@]}"; do
  ran=run
  [[ $name != test-browser ]] || ran=$browser
  awk -F '\t' -v s="$name" -v ran="$ran" '$1 == s { rc = $2; lg = $5; from = $6 } END { printf "%s\t%s\t%s\t%s\n", s, (rc == "" ? 1 : rc), lg, (from == "" || from == "run" ? ran : from) }' \
    "$VERIFY_OUT/exit-codes.tsv" >> "$GATE_ITEMS"
done
