#!/usr/bin/env bash
# linux-client (client, full): the Linux client from the snapshot (package:linux: a user-local tar.gz with the
# .desktop entry; apps/desktop/scripts/package-linux.mjs) with the embedded Tailscale node (tsnode, built from the
# snapshot's apps/desktop/tsnode below, sealed into resources/tsnode by the packer), on this run's Electron. Checks:
# the archive holds one top-level directory with the client executable, its icon, its .desktop entry and tsnode; then
#  W/delivery/Polyforge-<v>-linux-amd64.tar.gz (hard link; the channel's linux-client/linux-amd64/ file) + SHA256SUMS
#  line. linux-amd64 only (LINUX_CLIENT_PLATFORMS).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

client=$P/desktop
client_version=$(jq -r .version "$client/package.json" 2> /dev/null || jq -r .version "$APPS/desktop/package.json")
built=polyforge-client_${client_version}_amd64.tar.gz
delivered=Polyforge-$VERSION-linux-amd64.tar.gz
# tsnode (ts_omit_logtail drops the logtail dependency, which the embedded node does not need): passed to
# package:linux as PF_TSNODE; the packer seals it into resources/tsnode.
run mkdir -p "$W/tsnode-linux-amd64"
run_in "$P/desktop/tsnode" "$L/tsnode-build.log" env GOWORK=off GOOS=linux GOARCH=amd64 \
  go build -tags ts_omit_logtail -trimpath -o "$W/tsnode-linux-amd64/tsnode" .
run rm -f "$client/release/$built"
run_in "$client" "$L/linux-client-package.log" env "PF_TSNODE=$W/tsnode-linux-amd64/tsnode" flock "$HEAVY_LOCK" npm run package:linux ||
  die "package:linux 失败（见 $L/linux-client-package.log）"
check "$built 已生成" test -s "$client/release/$built"
# shellcheck disable=SC2016  # expanded by bash -c
check "归档只有一个顶层目录 $client_version/，含 polyforge-client、图标、.desktop 与 tsnode" bash -c '
  top=$(tar -tzf "$1" | cut -d / -f1 | sort -u)
  [[ $top == "$2" ]] && tar -tzf "$1" | grep -qx "$2/polyforge-client" && tar -tzf "$1" | grep -qx "$2/polyforge-client.png" &&
    tar -tzf "$1" | grep -qx "$2/resources/tsnode" && tar -tzf "$1" | grep -q "^$2/[^/]*\.desktop$"' _ "$client/release/$built" "$client_version"
run mkdir -p "$W/delivery"
run rm -f "$W/delivery/$delivered"
run ln "$client/release/$built" "$W/delivery/$delivered"
if ! dry; then
  (cd "$W/delivery" && sha256sum "$delivered") > "$W/delivery/$delivered.sha256"
  cat "$W/delivery/$delivered.sha256"
fi
