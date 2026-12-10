#!/usr/bin/env bash
# package: the snapshot's workstation/bundle/package.mjs (MPK, interface I3), once per arch, from W/web (the page), the
# snapshot's service (package.mjs builds the station bundle from it, CONTRACT 附录 D) + launcher, W/pf-artifact/<arch>
# (pf, the AIHub whose digest it pins, skills, workflows) and the runtime component (common.sh runtime_dir: the Node
# the snapshot's bundle/runtime.json pins, checked against its sha256):
#   W/bundle/<arch>/manifest-<v>.json   the signed Bundle envelope (payload schema 2, requires.base, components[].tree);
#                                       stage uploads it as is, never re-signed
#   W/bundle/<arch>/payload-<v>.json    its signed bytes (requires.base BUNDLE_REQUIRES_BASE, stage0 STAGE0, security
#                                       SECURITY: the fields the host's image check reads). No release.json: the
#                                       images are seedless (boot/CONTRACT.md 附录 B)
#   W/bundle/<arch>/components/{pf,runtime,station,web,workflows}.zip   blobs/sha256/<sha256> on the channel
# One --published for the whole run (PUBLISHED): the same inputs sign the same bytes on a rerun. The signing key reaches
# package.mjs on its stdin only (sign_bundle); --expect-key-id makes it refuse any other key before writing anything.
# The snapshot must still have its freeze fingerprint (no test or build changed it).
# --official-history: the channel's live Bundle's workflows/_official.json (live_official), so the new set's history
# keeps every official hash released before; none when the live Bundle carries no set.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

check "快照指纹未变（$W/source-fingerprint.txt）" assert_snapshot "$W"
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
# shellcheck disable=SC2016  # $1 is bash -c's
check "PUBLISHED 是本次运行的 UTC 时间（$PUBLISHED）" bash -c '[[ $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]' _ "$PUBLISHED"
run rm -rf "$W/bundle"
dry || : > "$L/package.log"
# The official lane set's history carries on from the channel's live Bundle: its set, when it has one. A rehearsal's
# test channel has no release history to carry.
history=()
for arch in "${ARCHES[@]}"; do
  (( ! REHEARSAL )) || break
  if dry; then note "频道 $DIST_CHANNEL 上线 Bundle（$arch）的 workflows/_official.json → W/official-history-$arch.json，有就传 --official-history"; continue; fi
  live_official "$MIRROR_ROOT" "$DIST_CHANNEL" "$arch" "$W/official-history-$arch.json" || die "读不出频道 $DIST_CHANNEL 上线 Bundle（$arch）的官方车道表"
done
if (( REHEARSAL )); then
  say '演练：不传 --official-history（test 频道没有要接续的发布历史）'
elif ! dry && [[ -f $W/official-history-amd64.json || -f $W/official-history-arm64.json ]]; then
  cmp -s "$W/official-history-amd64.json" "$W/official-history-arm64.json" || die '频道上线的两个架构 Bundle 的官方车道表不同'
  history=(--official-history "$W/official-history-amd64.json")
  say "官方车道表的 history 接续频道 $DIST_CHANNEL 上线 Bundle 的表（$(jq -r .release "$W/official-history-amd64.json")，W/official-history-amd64.json）"
elif ! dry; then
  say "频道 $DIST_CHANNEL 没有上线 Bundle 或它不带官方车道表（更早的版本）：不传 --official-history，本版表的 history 只有本版的哈希"
fi
for arch in "${ARCHES[@]}"; do
  digest=$(dryval "<W/pf-artifact/SHA256SUMS 里 $arch/aihub 的 sha256>" aihub_digest "$W/pf-artifact" "$arch")
  dry || [[ ${#digest} == 64 ]] || die "取不到 $arch/aihub 的 sha256"
  runtime=$(dryval "<ARTIFACTS/node/<runtime.json 的版本>/$arch>" runtime_dir "$arch") || die "准备不了 $arch 的 Node（runtime.json 钉值，见上）"
  sign_bundle "$L/package.log" "$P/workstation/bundle/package.mjs" --version "$VERSION" --channel "$DIST_CHANNEL" \
    --arch "$arch" --pf-artifact "$W/pf-artifact/$arch" --aihub-sha256 "$digest" --runtime "$runtime" --web "$W/web" --out "$W/bundle" \
    --published "$PUBLISHED" --requires-base "$BUNDLE_REQUIRES_BASE" --stage0 "$STAGE0" --security "$SECURITY" --key-name "$DIST_KEY_NAME" --expect-key-id "$DIST_KEY_ID" \
    --launcher "$P/workstation/launcher" "${history[@]}" || die "package.mjs $arch 失败（见 $L/package.log）"
  out=$W/bundle/$arch
  check "$arch 的 Bundle 信封用公钥验签（kind bundle、频道、版本）" node "$P/workstation/channel/envelope.mjs" verify \
    --public-key "$DIST_PUBKEY" --key-id "$DIST_KEY_ID" --channel "$DIST_CHANNEL" "$out/manifest-$VERSION.json"
done
if ! dry; then
  for arch in "${ARCHES[@]}"; do
    printf '%s\tchannel\t%s\n' "$arch" "$(jq -c '[.version, .platform, .requires, (.components | map([.name, .sha256[0:12], .size]))]' "$W/bundle/$arch/payload-$VERSION.json")"
  done
fi
