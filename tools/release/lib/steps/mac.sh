#!/usr/bin/env bash
# mac (app, image, full): the ad-hoc signed Mac package from the snapshot client. It ships only the seedless host
# image (no Bundle: its first start downloads the channel's, so the first launch needs the network):
#  image/full  this release's arm64 host image, kiri/export-base.mjs IMAGE VERSION DIR → base.json (stage0 from the
#              image label) + base.tar.zst, archived for good as ARTIFACTS/image/<v>/arm64 (an app run packages on it);
#  app         the last image release's archive (FULL_VERSION); base.json copied with version = this release (the app
#              reads its own version from base.json, MCL), the archive hard-linked, imageId/sha/size unchanged;
# no Developer ID, then
#  verify-mac.py (Info.plist, Resources/kiri = start.mjs + base/ = the export, app.asar = the snapshot build, the M
#  wording, blockmap, signature);
#  test:desktop on the out/ package:mac built;
#  W/delivery: Polyforge-<v>-arm64.zip (hard link; the channel's mac/ file and install-mac.sh's download),
#  Polyforge-<v>-arm64.dmg (hard link; the same signed app for the home page's browser download, owner 2026-12-03:
#  package:mac builds it with DMG_TOOLS and checks that the zip and the DMG both unpack to the signed bundle), UPGRADE.md,
#  SHA256SUMS. UPGRADE.md is lib/templates/UPGRADE-<VERSION>.md when this release has its own notes, else UPGRADE.md
#  (render_upgrade: PREV the last full release, VIA what /bundle/dev2 served before this release, NEXT, ZIP).
# The old rollback-to-previous.sh is not delivered from M on: it rewrote selection.json behind stage 0's back; going
# back is the offline revert of the M image (kiri/start.mjs does it on a failed start; UPGRADE.md gives the command).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

if [[ $MODE == app ]]; then image=${FULL_IMAGE_arm64:-<last-full arm64>}; else image=$(host_tag arm64); fi
client=$W/source/client
client_version=$(jq -r .version "$client/package.json" 2> /dev/null || jq -r .version "$V/client/package.json")
built_zip=polyforge-client_${client_version}_mac_arm64-kiri-bundled-adhoc.zip
delivered_zip=Polyforge-$VERSION-arm64.zip
built_dmg=${built_zip%.zip}.dmg
delivered_dmg=Polyforge-$VERSION-arm64.dmg

# 1. The base: the seedless arm64 host image (stage0 STAGE0), base.json with the release's version.
run rm -rf "$W/kiri-base"
archive=$(mac_base_dir "$( [[ $MODE == app ]] && echo "${FULL_VERSION:-<last-full>}" || echo "$VERSION")")
if [[ $MODE == app ]]; then
  check "上次镜像发布的 Mac 存档 $archive 在" test -f "$(dryval "$archive/base.json" echo "$archive/base.json")"
  run mkdir -p "$W/kiri-base"
  run ln "$archive/base.tar.zst" "$W/kiri-base/base.tar.zst"
  note "W/kiri-base/base.json ← $archive/base.json，version 改为 $VERSION（应用版本；镜像 ID、sha、大小不变）"
  dry || jq --arg v "$VERSION" '.version = $v' "$archive/base.json" > "$W/kiri-base/base.json"
else
  run_in "$W/source" "$L/mac-export-base.log" flock "$HEAVY_LOCK" node workstation/kiri/export-base.mjs "$image" "$VERSION" "$W/kiri-base"
  check "base.json 的镜像是 $image" test "$(dryval x jq -r .imageId "$W/kiri-base/base.json")" = "$(dryval x docker image inspect --format '{{.Id}}' "$image")"
  note "存档 $archive ← W/kiri-base（base.json、base.tar.zst；已有则必须逐字节相同）"
  if ! dry; then
    if [[ -d $archive ]]; then cmp -s "$archive/base.tar.zst" "$W/kiri-base/base.tar.zst" || die "$archive 已有别的字节"
    else mkdir -p "${archive%/*}" && cp -a "$W/kiri-base" "$archive.new" && chmod 0444 "$archive.new"/* && mv -T "$archive.new" "$archive"; fi
  fi
fi
check "base.json 是 linux/arm64、版本 $VERSION、level $BASE_LEVEL、stage0 $STAGE0（无种子镜像）" test "$(dryval x jq -r '[.platform, .version, .level, .stage0] | map(tostring) | join(" ")' "$W/kiri-base/base.json")" = \
  "$(dryval x echo "linux/arm64 $VERSION $BASE_LEVEL $STAGE0")"
check 'base.tar.zst 的 sha 与 base.json 一致' test "$(dryval x sha256sum "$W/kiri-base/base.tar.zst" | cut -d ' ' -f1)" = "$(dryval x jq -r .sha256 "$W/kiri-base/base.json")"

# 2. The package.
check '产品名 Polyforge' test "$(jq -r .build.productName "$client/package.json" 2> /dev/null || echo Polyforge)" = Polyforge
run rm -rf "$client/release" "$client/out"
mac_env=(env -u PF_CLIENT_SIGN_IDENTITY -u APPLE_KEYCHAIN_PROFILE
  "PF_KIRI_BASE_DIR=$W/kiri-base" "PF_KIRI_RUNTIME_ARCHIVE=$KIRI_RUNTIME_ARCHIVE" "RCODESIGN=$RCODESIGN" "PF_DMG_TOOLS=$DMG_TOOLS")
run_in "$client" "$L/mac-preflight.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac -- --preflight
run_in "$client" "$L/mac-package.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac
check "$built_zip 已生成" test -s "$client/release/$built_zip"
# shellcheck disable=SC2016  # expanded by bash -c
check "$built_dmg 已生成，sha256 与 .sha256 一致" bash -c 'cd "$1" && sha256sum --quiet -c "$2.sha256"' _ "$client/release" "$built_dmg"

# 3. Checks on the package.
run rm -rf "$W/mac-verify" "$W/mac-verify-asar"
run_to "$L/mac-verify.log" env RCODESIGN="$RCODESIGN" python3 -I "$LIB/smoke/verify-mac.py" "$W" "$image" "$built_zip" "$VERSION"
run_to "$L/mac-test-desktop.log" flock "$HEAVY_LOCK" bash "$LIB/run-desktop-smoke.sh" packaged "$client" "$W/desktop-mac"

# 4. The delivery directory.
run rm -rf "$W/delivery"
run mkdir -p "$W/delivery"
run ln "$client/release/$built_zip" "$W/delivery/$delivered_zip"
run ln "$client/release/$built_dmg" "$W/delivery/$delivered_dmg"
template=$(upgrade_template "$LIB/templates" "$VERSION")
via=$(dryval '<W/channel-before/arm64 的版本>' manifest_version "$W/channel-before/arm64")
note "UPGRADE.md ← $template（{{PREV}}=${FULL_VERSION:-<last-full>} {{VIA}}=$via {{NEXT}}=$VERSION {{ZIP}}=$delivered_zip）"
if ! dry; then
  render_upgrade "$template" "$FULL_VERSION" "$via" "$VERSION" "$delivered_zip" > "$W/delivery/UPGRADE.md" ||
    die "UPGRADE.md 生成失败（$template）"
fi
run_in "$W/delivery" "$W/delivery/SHA256SUMS" sha256sum "$delivered_zip" "$delivered_dmg" UPGRADE.md
if ! dry; then
  cat "$W/delivery/SHA256SUMS"
  grep -E '^(PASS|INFO)' "$L/mac-verify.log" | cut -c1-160
fi
