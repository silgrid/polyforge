#!/usr/bin/env bash
# package: the snapshot's workstation/bundle/package.mjs (MPK, interface I3), once per arch, from W/web (the page), the
# snapshot's service (package.mjs builds the station bundle from it, CONTRACT 附录 D) + launcher and W/pf-artifact/<arch>
# (pf, the AIHub whose digest it pins, skills, workflows):
#   W/bundle/<arch>/manifest-<v>.json   the signed Bundle envelope (payload schema 2, requires.base, components[].tree);
#                                       stage uploads it as is, never re-signed
#   W/bundle/<arch>/payload-<v>.json    its signed bytes (requires.base BUNDLE_REQUIRES_BASE, stage0 STAGE0, security
#                                       SECURITY: the fields the host's image check reads). No release.json: the
#                                       images are seedless (boot/CONTRACT.md 附录 B)
#   W/bundle/<arch>/components/{pf,station,web,workflows}.zip   blobs/sha256/<sha256> on the channel
#   W/bundle/<arch>/legacy/{bundle-<v>-<arch>.zip,manifest.json,manifest.sig}   the old format for /bundle/dev2
# W/release/dev2/<arch>/ hard-links the legacy three files: the old-channel smoke and publish-legacy read them there.
# One --published for the whole run (PUBLISHED): the same inputs sign the same bytes on a rerun. The signing key reaches
# package.mjs on its stdin only (sign_bundle); --expect-key-id makes it refuse any other key before writing anything.
# The snapshot must still have its freeze fingerprint (no test or build changed it).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

check "快照指纹未变（$W/source-fingerprint.txt）" assert_snapshot "$W"
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
# shellcheck disable=SC2016  # $1 is bash -c's
check "PUBLISHED 是本次运行的 UTC 时间（$PUBLISHED）" bash -c '[[ $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]' _ "$PUBLISHED"
run rm -rf "$W/bundle" "$W/release"
dry || : > "$L/package.log"
for arch in "${ARCHES[@]}"; do
  digest=$(dryval "<W/pf-artifact/SHA256SUMS 里 $arch/aihub 的 sha256>" aihub_digest "$W/pf-artifact" "$arch")
  dry || [[ ${#digest} == 64 ]] || die "取不到 $arch/aihub 的 sha256"
  sign_bundle "$L/package.log" "$P/workstation/bundle/package.mjs" --version "$VERSION" --channel "$DIST_CHANNEL" \
    --arch "$arch" --pf-artifact "$W/pf-artifact/$arch" --aihub-sha256 "$digest" --web "$W/web" --out "$W/bundle" \
    --published "$PUBLISHED" --requires-base "$BUNDLE_REQUIRES_BASE" --stage0 "$STAGE0" --security "$SECURITY" --key-name "$DIST_KEY_NAME" --expect-key-id "$DEV_KEY_ID" \
    --launcher "$P/workstation/launcher" || die "package.mjs $arch 失败（见 $L/package.log）"
  out=$W/bundle/$arch
  check "$arch 的 Bundle 信封用公钥验签（kind bundle、频道、版本）" node "$P/workstation/channel/envelope.mjs" verify \
    --public-key "$PUBKEY" --key-id "$DEV_KEY_ID" --channel "$DIST_CHANNEL" "$out/manifest-$VERSION.json"
  check "$arch 的老格式 manifest 签名有效" manifest_verified "$PUBKEY" "$out/legacy"
  run mkdir -p "$W/release/$CHANNEL/$arch"
  for item in "bundle-$VERSION-$arch.zip" manifest.json manifest.sig; do
    run ln "$out/legacy/$item" "$W/release/$CHANNEL/$arch/$item"
  done
done
if ! dry; then
  for arch in "${ARCHES[@]}"; do
    printf '%s\tchannel\t%s\n' "$arch" "$(jq -c '[.version, .platform, .requires, (.components | map([.name, .sha256[0:12], .size]))]' "$W/bundle/$arch/payload-$VERSION.json")"
    printf '%s\tdev2\t%s\n' "$arch" "$(jq -r '[.version,.platform,.archive,.sha256,.size]|@tsv' "$W/release/$CHANNEL/$arch/manifest.json")"
  done
fi
