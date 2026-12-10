#!/usr/bin/env bash
# mac (app, image, full): the ad-hoc signed Mac package from the snapshot client. It ships no host image (MACSPLIT,
# dev.31): Resources/kiri is start.mjs, the Kiri runtime and release.json (PF_APP_RELEASE = this release, the version the
# app compares; the lowest base level it runs, kiri-pin.mjs MIN_BASE_LEVEL); the app downloads the channel's base/arm64
# on its first start and on 「升级镜像」, and that seedless image downloads the channel's Bundle, so the first launch needs
# the network. W/mac-base.json names the arm64 base the app pairs with ({version, level, imageId, stage0}: stage.sh puts
# them in the mac-app envelope as baseLevel, stage0 and image, read only by the image check of dev.30 and older stations
# on a Mac; transition for a rollback to dev.30: drop the three fields once no dev.30 Bundle reads the channel, i.e. when
# the dev.30 rollback window closes):
#  image/full  this run's export (images.sh: W/host/polyforge-base-<v>-arm64.json);
#  app         the channel's live base/arm64 pointer in the mirror, verified (live_mac_base, lib/common.sh);
# its level must reach the app's lowest base level. No Developer ID, then
#  verify-mac.py (Info.plist, Resources/kiri = start.mjs + runtime + release.json and no base, app.asar = the snapshot
#  build, the M wording, blockmap, signature);
#  test:desktop on the out/ package:mac built;
#  W/delivery: Polyforge-<v>-arm64.zip (hard link; the channel's mac/ file and install-mac.sh's download),
#  Polyforge-<v>-arm64.dmg (hard link; the same signed app for the home page's browser download, owner 2026-12-03:
#  package:mac builds it with DMG_TOOLS and checks that the zip and the DMG both unpack to the signed bundle), UPGRADE.md,
#  SHA256SUMS. UPGRADE.md is lib/templates/UPGRADE-<VERSION>.md when this release has its own notes, else UPGRADE.md
#  (render_upgrade: PREV the last full release, VIA = PREV (only dev.24's and dev.26's own notes used it, from the
#  retired old channel), NEXT, ZIP).
# The old rollback-to-previous.sh is not delivered from M on: it rewrote selection.json behind stage 0's back; going
# back is the offline revert of the M image (kiri/start.mjs does it on a failed start; UPGRADE.md gives the command).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

client=$P/client
client_version=$(jq -r .version "$client/package.json" 2> /dev/null || jq -r .version "$APPS/client/package.json")
built_zip=polyforge-client_${client_version}_mac_arm64-kiri-bundled-adhoc.zip
delivered_zip=Polyforge-$VERSION-arm64.zip
built_dmg=${built_zip%.zip}.dmg
delivered_dmg=Polyforge-$VERSION-arm64.dmg

# 1. The arm64 base the app pairs with (W/mac-base.json); its level reaches the app's lowest base level.
run rm -f "$W/mac-base.json"
if [[ $MODE == app ]]; then
  note "W/mac-base.json ← 频道 ${DIST_CHANNEL:-?} 上线的 base/arm64（镜像目录 $MIRROR_ROOT，验签：key id、频道、kind base、linux/arm64）"
  if ! dry; then
    live_mac_base "$MIRROR_ROOT" "$DIST_CHANNEL" > "$W/mac-base.json" || die "频道 $DIST_CHANNEL 没有可用的 arm64 base（Mac 应用首次启动要下载它）"
  fi
else
  export_json=$W/host/polyforge-base-$VERSION-arm64.json
  note "W/mac-base.json ← W/host/${export_json##*/}（本次 images 的 arm64 导出）"
  dry || jq -c '{version, level, imageId, stage0}' "$export_json" > "$W/mac-base.json" || die "没有 $export_json（images 步骤的 arm64 导出）"
  check "配对的 arm64 base 是本次的：版本 $VERSION、level $BASE_LEVEL、stage0 $STAGE0" \
    test "$(dryval x jq -r '[.version, .level, .stage0] | map(tostring) | join(" ")' "$W/mac-base.json")" = "$(dryval x echo "$VERSION $BASE_LEVEL $STAGE0")"
fi
min_base() { node --input-type=module -e 'process.stdout.write(String((await import(process.argv[1])).MIN_BASE_LEVEL))' "$1/src/main/kiri-pin.mjs"; }
min_level=$(min_base "$client" 2> /dev/null || min_base "$APPS/client")
check "配对的 arm64 base 的 level 不低于应用要求的最低 base level $min_level" \
  test "$(dryval "$min_level" jq -r .level "$W/mac-base.json")" -ge "$min_level"

# 2. The package.
check '产品名 Polyforge' test "$(jq -r .build.productName "$client/package.json" 2> /dev/null || echo Polyforge)" = Polyforge
run rm -rf "$client/release" "$client/out"
# The dev channel's package is the 开发版 app (release.json dev: true); every other channel's is not.
app_dev=0
[[ $DIST_CHANNEL == dev ]] && app_dev=1
mac_env=(env -u PF_CLIENT_SIGN_IDENTITY -u APPLE_KEYCHAIN_PROFILE
  "PF_APP_RELEASE=$VERSION" "PF_APP_DEV=$app_dev" "PF_KIRI_RUNTIME_ARCHIVE=$KIRI_RUNTIME_ARCHIVE" "RCODESIGN=$RCODESIGN" "PF_DMG_TOOLS=$DMG_TOOLS")
# Under the kit's umask 022 (dev-release.sh): a shell's 077 gave the ZIP 0700 directories and 0600 files (app.asar,
# CodeResources, Resources/kiri; dev.31's are 0755/0644). verify-mac.py checks every entry.
run_in "$client" "$L/mac-preflight.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac -- --preflight
run_in "$client" "$L/mac-package.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac
check "$built_zip 已生成" test -s "$client/release/$built_zip"
# shellcheck disable=SC2016  # expanded by bash -c
check "$built_dmg 已生成，sha256 与 .sha256 一致" bash -c 'cd "$1" && sha256sum --quiet -c "$2.sha256"' _ "$client/release" "$built_dmg"

# 3. Checks on the package.
run rm -rf "$W/mac-verify" "$W/mac-verify-asar"
run_to "$L/mac-verify.log" env RCODESIGN="$RCODESIGN" python3 -I "$LIB/smoke/verify-mac.py" "$W" "$built_zip" "$VERSION" "$app_dev"
run_to "$L/mac-test-desktop.log" flock "$HEAVY_LOCK" bash "$LIB/run-desktop-smoke.sh" packaged "$client" "$W/desktop-mac"

# 4. The delivery directory.
run rm -rf "$W/delivery"
run mkdir -p "$W/delivery"
run ln "$client/release/$built_zip" "$W/delivery/$delivered_zip"
run ln "$client/release/$built_dmg" "$W/delivery/$delivered_dmg"
template=$(upgrade_template "$LIB/templates" "$VERSION")
note "UPGRADE.md ← $template（{{PREV}}={{VIA}}=${FULL_VERSION:-<last-full>} {{NEXT}}=$VERSION {{ZIP}}=$delivered_zip）"
if ! dry; then
  render_upgrade "$template" "$FULL_VERSION" "$FULL_VERSION" "$VERSION" "$delivered_zip" > "$W/delivery/UPGRADE.md" ||
    die "UPGRADE.md 生成失败（$template）"
fi
run_in "$W/delivery" "$W/delivery/SHA256SUMS" sha256sum "$delivered_zip" "$delivered_dmg" UPGRADE.md
if ! dry; then
  cat "$W/delivery/SHA256SUMS"
  grep -E '^(PASS|INFO)' "$L/mac-verify.log" | cut -c1-160
fi
