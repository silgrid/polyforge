#!/usr/bin/env bash
# The release's own checks on an archive of HEAD, exactly as the release runs them: its snapshot (dependencies without install
# scripts), its precheck.sh, then its verify checks (tools/release/lib/verify-items.sh), reused where an earlier record holds.
set -uo pipefail
: "${GATE_OUT:?}" "${GATE_ITEMS:?}"
# this run's own heavy lock: the release's would queue the gate behind any release on the machine
export RELEASE_HEAVY_LOCK=${RELEASE_HEAVY_LOCK:-$GATE_OUT/heavy.lock}
# verify runs beside the other gate lanes: 1.5x the CPUs of load before it falls back to serial
export VERIFY_PARALLEL_MAX_LOAD=${VERIFY_PARALLEL_MAX_LOAD:-$(( $(nproc) * 3 / 2 ))}
# in that fallback Playwright would count the CPUs the other lanes leave idle, and take one worker
export VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-8}
# shellcheck source=../../release/lib/env-settings.sh
. tools/release/lib/env-settings.sh
# shellcheck source=../../release/lib/common.sh
. tools/release/lib/common.sh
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
(( ${#VERIFY_TO_RUN[@]} == 0 )) || verify_items_run "$g/source" "$g" "${VERIFY_TO_RUN[@]}"
for name in "${VERIFY_ITEMS[@]}"; do
  awk -F '\t' -v s="$name" '$1 == s { rc = $2; lg = $5; from = $6 } END { printf "%s\t%s\t%s\t%s\n", s, (rc == "" ? 1 : rc), lg, (from == "" ? "run" : from) }' \
    "$VERIFY_OUT/exit-codes.tsv" >> "$GATE_ITEMS"
done
