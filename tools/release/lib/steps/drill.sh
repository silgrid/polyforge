#!/usr/bin/env bash
# drill (image, full): the owner's Mac path on arm64 (QEMU), lib/smoke/msmoke.py with this release's arm64 seedless host
# image and the local arm64 test channel (the first boot and the takeover download from it):
#  prepare       the local test channel for arm64 (throwaway key) in W/drill-chan;
#  revert        the first boot from that channel, online V → V+1 → back to V; offline: V+1 again, reverted by
#                `bootloader revert` in a --network none container (as kiri/start.mjs does after a failed start), then
#                the image boots the volume on V.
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
runtime=$(dryval "<ARTIFACTS/node/…/arm64>" runtime_dir arm64) || die '准备不了 arm64 的 Node'
run_to "$L/drill-prepare.log" flock "$HEAVY_LOCK" "${msmoke[@]}" prepare --work "$W/drill-chan" --source "$P" \
  --bundle "$W/bundle/arm64" --pf-artifact "$W/pf-artifact/arm64" --runtime "$runtime" --web "$W/web" --image "$image" --version "$VERSION" \
  --arch arm64 --tag "${PFX}drill" ${official_history[@]+"${official_history[@]}"} || die "arm64 测试频道准备失败（见 $L/drill-prepare.log）"
failed=0
for mode in revert; do
  if run_to "$L/drill-$mode.log" flock "$HEAVY_LOCK" "${msmoke[@]}" "$mode" --work "$W/drill-chan" --prefix "${PFX}drill-$mode" \
      --platform linux/arm64 --image "$image"; then rc=0; else rc=$?; fi
  dry || printf '%-14s %s %s\n' "$mode" "$rc" "$(grep -E '^RESULT ' "$L/drill-$mode.log" || echo '（无 RESULT 行）')"
  (( rc == 0 )) || failed=1
done
dry || rm -rf "$W/drill-chan/secrets"
(( failed == 0 )) || die 'arm64 演练有失败项'
