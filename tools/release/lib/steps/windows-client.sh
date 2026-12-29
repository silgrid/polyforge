#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

client=$P/desktop
client_version=$(jq -r .version "$client/package.json" 2> /dev/null || jq -r .version "$APPS/desktop/package.json")
built=polyforge-client_${client_version}_windows_amd64.exe
delivered=Polyforge-$VERSION-windows-amd64.exe
run rm -f "$client/release/$built"
run_in "$client" "$L/windows-client-package.log" flock "$HEAVY_LOCK" env "PF_APP_RELEASE=$VERSION" npm run package:windows ||
  die "package:windows 失败（见 $L/windows-client-package.log）"
check "$built 里没有 .node，app.asar 读得出" node "$W/source/tools/release/lib/client-package-check.mjs" "$client/release/$built"
run mkdir -p "$W/delivery"
run rm -f "$W/delivery/$delivered"
run ln "$client/release/$built" "$W/delivery/$delivered"
if ! dry; then
  (cd "$W/delivery" && sha256sum "$delivered") > "$W/delivery/$delivered.sha256"
  cat "$W/delivery/$delivered.sha256"
fi
