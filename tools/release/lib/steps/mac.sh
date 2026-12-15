#!/usr/bin/env bash
# mac (client, full): the ad-hoc signed Mac app from the snapshot client, nothing bundled beside it but
# Resources/release.json (PF_APP_RELEASE = this release, the version the app compares) and Resources/tsnode (the
# embedded Tailscale node, built from the snapshot's apps/desktop/tsnode below). No Developer ID, then
#  verify-mac.py (Info.plist, Resources/release.json, app.asar = the snapshot build, the wording, blockmap, signature,
#  tsnode's nested code directory);
#  test:desktop on the out/ package:mac built;
#  W/delivery: Polyforge-<v>-arm64.zip (hard link; the channel's mac/ file and install-mac.sh's download),
#  Polyforge-<v>-arm64.dmg (hard link; the same signed app for the home page's browser download: package:mac builds it
#  with DMG_TOOLS and checks that the zip and the DMG both unpack to the signed bundle), UPGRADE.md, SHA256SUMS.
#  UPGRADE.md is lib/templates/UPGRADE-<VERSION>.md when this release has its own notes, else UPGRADE.md (render_upgrade:
#  PREV = VIA = the last release, NEXT, ZIP).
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

# 1. The embedded Tailscale node (tsnode): built from the snapshot's apps/desktop/tsnode (ts_omit_logtail drops
# the logtail dependency, which the embedded node does not need), passed to package:mac as PF_TSNODE, which seals
# it into Contents/Resources/tsnode before signing.
run mkdir -p "$W/tsnode-darwin-arm64"
run_in "$P/desktop/tsnode" "$L/tsnode-build.log" env GOWORK=off GOOS=darwin GOARCH=arm64 \
  go build -tags ts_omit_logtail -trimpath -o "$W/tsnode-darwin-arm64/tsnode" .

# 2. The package.
check '产品名 Polyforge' test "$(jq -r .build.productName "$client/package.json" 2> /dev/null || echo Polyforge)" = Polyforge
run rm -rf "$client/release" "$client/out"
mac_env=(env -u PF_CLIENT_SIGN_IDENTITY -u APPLE_KEYCHAIN_PROFILE
  "PF_APP_RELEASE=$VERSION" "RCODESIGN=$RCODESIGN" "PF_DMG_TOOLS=$DMG_TOOLS" "PF_TSNODE=$W/tsnode-darwin-arm64/tsnode")
# Under the kit's umask 022 (dev-release.sh): a shell's 077 gives the ZIP 0700 directories and 0600 files (app.asar,
# CodeResources). verify-mac.py checks every entry.
run_in "$client" "$L/mac-preflight.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac -- --preflight
run_in "$client" "$L/mac-package.log" flock "$HEAVY_LOCK" "${mac_env[@]}" npm run package:mac
check "$built_zip 已生成" test -s "$client/release/$built_zip"
# shellcheck disable=SC2016  # expanded by bash -c
check "$built_dmg 已生成，sha256 与 .sha256 一致" bash -c 'cd "$1" && sha256sum --quiet -c "$2.sha256"' _ "$client/release" "$built_dmg"

# 3. Checks on the package.
run rm -rf "$W/mac-verify" "$W/mac-verify-asar"
run_to "$L/mac-verify.log" env RCODESIGN="$RCODESIGN" python3 -I "$LIB/smoke/verify-mac.py" "$W" "$built_zip" "$VERSION"
run_to "$L/mac-test-desktop.log" flock "$HEAVY_LOCK" bash "$LIB/run-desktop-smoke.sh" packaged "$client" "$W/desktop-mac"

# 4. The delivery directory.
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
