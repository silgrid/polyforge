#!/usr/bin/env bash
# g8.sh: the release's own checks on an archive of HEAD, exactly as the release runs them: the snapshot (git archive,
# dependencies as the release's deps step installs them, without install scripts; the client built in it), the
# release kit's precheck.sh (its checks 1–7) on that product tree, and the verify step's 14 checks
# (tools/release/lib/verify-items.sh) — each one whose earlier gate record still holds for it reused per check
# (verify_plan), the others run. Writes one item line per check into GATE_ITEMS: snapshot, precheck, then the 14
# under their VERIFY_ITEMS names.
set -uo pipefail
: "${GATE_OUT:?}" "${GATE_ITEMS:?}"
# this run's own heavy lock: the release's would queue the gate behind any release on the machine
export RELEASE_HEAVY_LOCK=${RELEASE_HEAVY_LOCK:-$GATE_OUT/heavy.lock}
# the gate runs verify beside the other gate lanes: allow 1.5x the CPUs of load before falling back to serial (the
# release verify keeps its own default); an externally set limit wins
export VERIFY_PARALLEL_MAX_LOAD=${VERIFY_PARALLEL_MAX_LOAD:-$(( $(nproc) * 3 / 2 ))}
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
