#!/usr/bin/env bash
# installer (full only): the Linux host installer package from the snapshot (workstation/package-installer.sh, MLNX;
# bytes depend only on the inputs: SOURCE_DATE_EPOCH=0) with
#   --base W/host/polyforge-base-<v>-amd64.tar.zst   (images)   --caddy W/caddy/<file> --caddy-source CADDY_SOURCE (caddy)
#   --channel W/channel-config/channel.json          (the host image's own, keyId DEV_KEY_ID)
# -> W/installer/polyforge-host-installer-v<v>.tar.gz + .sha256 + .manifest.json (the installer payload without channel
# and published: stage adds them). Checked: image.json's base = the exported file and the amd64 image ID, caddy = the
# archive record; the package's channel.json = the image's.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

archive=polyforge-host-installer-v$VERSION.tar.gz
manifest=polyforge-host-installer-v$VERSION.manifest.json
host=$W/host/polyforge-base-$VERSION-amd64.tar.zst
caddy=$W/caddy/$(dryval '<caddy 文件>' jq -r .file "$W/caddy/caddy.json")
run rm -rf "$W/installer" "$W/installer-x"
run_in "$W/source/workstation" "$L/installer-package.log" env SOURCE_DATE_EPOCH=0 bash ./package-installer.sh "v$VERSION" "$W/installer" \
  --base "$host" --caddy "$caddy" --caddy-source "$CADDY_SOURCE" --channel "$W/channel-config/channel.json"
run_in "$W/installer" "$L/installer-sha.log" sha256sum -c "$archive.sha256"
note "核对 image.json：base.file/sha256/imageId = W/host 与 amd64 镜像 ID，level $BASE_LEVEL，version $VERSION；caddy = W/caddy/caddy.json；channel.json = W/channel-config"
if dry; then exit 0; fi
mkdir -p "$W/installer-x"
tar -xzf "$W/installer/$archive" -C "$W/installer-x"
pkg=$W/installer-x/polyforge-host-installer
jq -e --arg f "${host##*/}" --arg s "$(cut -d ' ' -f1 "$host.sha256")" --arg id "$(cut -d ' ' -f1 "$W/image-amd64/image-id.txt")" \
  --arg v "$VERSION" --argjson l "$BASE_LEVEL" \
  '.base.file == $f and .base.sha256 == $s and .base.imageId == $id and .base.version == $v and .base.level == $l' "$pkg/image.json" > /dev/null ||
  die "image.json 的 base 不是本次导出的主机镜像：$(jq -c .base "$pkg/image.json")"
jq -e --slurpfile c "$W/caddy/caddy.json" '.caddy | {file, size, sha256, rawSize, imageId, source} == ($c[0] | {file, size, sha256, rawSize, imageId, source})' \
  "$pkg/image.json" > /dev/null || die "image.json 的 caddy 不是存档记录：$(jq -c .caddy "$pkg/image.json")"
cmp <(jq -cS . "$pkg/channel.json") <(jq -cS . "$W/channel-config/channel.json") || die '安装包的 channel.json 不是镜像的'
jq -e --slurpfile i "$pkg/image.json" '.base == $i[0].base and .caddy == $i[0].caddy and .kind == "installer"' "$W/installer/$manifest" > /dev/null ||
  die "$manifest 的 base/caddy 与 image.json 不同"
cat "$W/installer/$archive.sha256"
jq -c '{version, file, size, sha256, base: .base.imageId, caddy: .caddy.imageId}' "$W/installer/$manifest"
