#!/usr/bin/env bash
# drill (image, full): the owner's Mac path on arm64 (QEMU), lib/smoke/msmoke.py with this release's arm64 seedless host
# image and the local arm64 test channel (the first boot and the takeover download from it):
#  prepare       the local test channel for arm64 (throwaway key) in W/drill-chan;
#  legacy-adopt  the last dev.22–25 arm64 volume (common.sh LEGACY_*) with its AIHub, taken over: the candidate adopted,
#                AIHub running, data kept (--no-reject: the rejected-seed half runs on amd64 in smoke-local);
#  revert        online M → M+1 → back to M; offline: the adopted dev.25 volume reverted by `bundle.mjs revert` in a
#                --network none container (as kiri/start.mjs does after a failed start), then the dev.25 image boots it.
# Replaces the dev.14–25 drill with rollback-to-previous.sh (M-design §4.4: going back is stage 0's offline revert).
# Logs L/drill-<mode>.log; names start with PFXdrill (removed by msmoke.py, and by docker-restore otherwise).
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

image=$(host_tag arm64)
msmoke=(python3 -I "$LIB/smoke/msmoke.py")
# The package step packaged against the channel's live workflows table when it had one (W/official-history-<arch>.json).
official_history=()
[[ ! -f $W/official-history-arm64.json ]] || official_history=(--official-history "$W/official-history-arm64.json")
run rm -rf "$W/drill-chan"
run_to "$L/drill-prepare.log" flock "$HEAVY_LOCK" "${msmoke[@]}" prepare --work "$W/drill-chan" --source "$P" \
  --bundle "$W/bundle/arm64" --pf-artifact "$W/pf-artifact/arm64" --web "$W/web" --image "$image" --version "$VERSION" \
  --arch arm64 --tag "${PFX}drill" ${official_history[@]+"${official_history[@]}"} || die "arm64 测试频道准备失败（见 $L/drill-prepare.log）"
failed=0
for mode in legacy-adopt revert; do
  extra=()
  [[ $mode != legacy-adopt ]] || extra=(--no-reject)
  if run_to "$L/drill-$mode.log" flock "$HEAVY_LOCK" "${msmoke[@]}" "$mode" --work "$W/drill-chan" --prefix "${PFX}drill-$mode" \
      --platform linux/arm64 --image "$image" --old-image "$LEGACY_IMAGE_arm64" \
      --old-version "$LEGACY_VERSION" "${extra[@]}"; then rc=0; else rc=$?; fi
  dry || printf '%-14s %s %s\n' "$mode" "$rc" "$(grep -E '^RESULT ' "$L/drill-$mode.log" || echo '（无 RESULT 行）')"
  (( rc == 0 )) || failed=1
done
dry || rm -rf "$W/drill-chan/secrets"
(( failed == 0 )) || die 'arm64 演练有失败项'
