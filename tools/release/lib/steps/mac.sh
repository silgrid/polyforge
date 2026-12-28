#!/usr/bin/env bash
# mac (client, full): the ad-hoc signed Mac app (no Developer ID) from the snapshot, checked, then the delivery directory: the zip (the
# channel's mac/ file, which install-mac.sh downloads), the DMG for the home page's browser download, UPGRADE.md and SHA256SUMS.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

client=$P/desktop
client_version=$(jq -r .version "$client/package.json" 2> /dev/null || jq -r .version "$APPS/desktop/package.json")
built_zip=polyforge-client_${client_version}_mac_arm64-adhoc.zip
built_dmg=${built_zip%.zip}.dmg
delivered_zip=Polyforge-$VERSION-arm64.zip
delivered_dmg=Polyforge-$VERSION-arm64.dmg

check '产品名 Polyforge' test "$(jq -r .build.productName "$client/package.json" 2> /dev/null || echo Polyforge)" = Polyforge
run rm -rf "$client/release" "$client/out"
mac_env=(env -u PF_CLIENT_SIGN_IDENTITY -u APPLE_KEYCHAIN_PROFILE
  "PF_APP_RELEASE=$VERSION" "RCODESIGN=$RCODESIGN" "PF_DMG_TOOLS=$DMG_TOOLS")
# Under the kit's umask: a shell's 077 would give the ZIP 0700 directories and 0600 files. verify-mac.py checks every entry.
run_in "$client" "$L/mac-preflight.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac -- --preflight
run_in "$client" "$L/mac-package.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac
check "$built_zip 已生成" test -s "$client/release/$built_zip"
# shellcheck disable=SC2016  # expanded by bash -c
check "$built_dmg 已生成，sha256 与 .sha256 一致" bash -c 'cd "$1" && sha256sum --quiet -c "$2.sha256"' _ "$client/release" "$built_dmg"

run rm -rf "$W/mac-verify" "$W/mac-verify-asar"
run_to "$L/mac-verify.log" env RCODESIGN="$RCODESIGN" python3 -I "$LIB/smoke/verify-mac.py" "$W" "$built_zip" "$VERSION"
run_to "$L/mac-test-desktop.log" flock "$HEAVY_LOCK" bash "$LIB/run-desktop-smoke.sh" packaged "$client" "$W/desktop-mac"

run rm -rf "$W/delivery"
run mkdir -p "$W/delivery"
run ln "$client/release/$built_zip" "$W/delivery/$delivered_zip"
run ln "$client/release/$built_dmg" "$W/delivery/$delivered_dmg"
template=$(upgrade_template "$LIB/templates" "$VERSION")
note "UPGRADE.md ← $template（{{PREV}}={{VIA}}=${LAST_VERSION:-<上次发布>} {{NEXT}}=$VERSION {{ZIP}}=$delivered_zip）"
if ! dry; then
  render_upgrade "$template" "$LAST_VERSION" "$LAST_VERSION" "$VERSION" "$delivered_zip" > "$W/delivery/UPGRADE.md" ||
    die "UPGRADE.md 生成失败（$template）"
fi
run_in "$W/delivery" "$W/delivery/SHA256SUMS" sha256sum "$delivered_zip" "$delivered_dmg" UPGRADE.md
if ! dry; then
  cat "$W/delivery/SHA256SUMS"
  grep -E '^(PASS|INFO)' "$L/mac-verify.log" | cut -c1-160
fi
