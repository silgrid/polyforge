#!/usr/bin/env bash
# caddy (full only): the Caddy image of the Linux HTTPS front as a zstd `docker save`, pinned by sha256 and image ID
# (plan-v2 §4.2 installer.caddy; the channel's deps/amd64/ file, immutable: its name never takes other bytes).
#   ARTIFACTS/caddy/caddy-<tag>-<imageId 12>-amd64.tar.zst + caddy.json {file, size, sha256, rawSize, imageId, source}
# made once from the local CADDY_IMAGE (ID = CADDY_IMAGE_ID, repo digest = CADDY_SOURCE's), then reused byte for byte
# by every release (a new `docker save` would not be the same bytes). The save goes through the snapshot's oci-fixup.mjs
# (polyforge#323): Kiri's docker save has no index.json, which the check below and package-installer.sh read; the fixup
# adds it, every member and the image ID unchanged (an archive that has one, Docker 25 or later, passes through). Each run checks the archive: sha256 and size =
# the record, its config blob = CADDY_IMAGE_ID, one image in index.json, linux/amd64; W/caddy/ hard-links it (a
# byte-checked copy across filesystems: lib/common.sh link_into).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dir=$ARTIFACTS/caddy
tag=${CADDY_IMAGE#*:}
file=caddy-$tag-${CADDY_IMAGE_ID:7:12}-amd64.tar.zst
note "$dir/$file 已有 → 核对；没有 → docker save $CADDY_IMAGE_ID | oci-fixup.mjs | zstd -19（$CADDY_IMAGE 的 ID 与 RepoDigests 先核对）"
note "W/caddy/$file ← 硬链接（跨文件系统则复制并逐字节核对）；caddy.json {file, size, sha256, rawSize, imageId: $CADDY_IMAGE_ID, source: $CADDY_SOURCE}"
if dry; then exit 0; fi
archive_ok() {   # the archive is the recorded bytes and holds CADDY_IMAGE_ID for linux/amd64
  local tmp
  [[ $(sha256sum "$dir/$file" | cut -d ' ' -f1) == "$(jq -r .sha256 "$dir/caddy.json")" ]] || { echo "$file 的 sha256 与记录不同" >&2; return 1; }
  [[ $(stat -c %s "$dir/$file") == "$(jq -r .size "$dir/caddy.json")" ]] || { echo "$file 的大小与记录不同" >&2; return 1; }
  [[ $(jq -r '.file + " " + .imageId + " " + .source' "$dir/caddy.json") == "$file $CADDY_IMAGE_ID $CADDY_SOURCE" ]] || { echo 'caddy.json 与钉值不同' >&2; return 1; }
  tmp=$(mktemp -d)
  zstd -dcq "$dir/$file" | tar -xf - -C "$tmp" index.json manifest.json
  [[ $(jq '.manifests | length' "$tmp/index.json") == 1 && $(jq -r '.[0].Config' "$tmp/manifest.json") == "blobs/sha256/${CADDY_IMAGE_ID#sha256:}" ]] ||
    { rm -rf "$tmp"; echo "$file 不是 $CADDY_IMAGE_ID 一个镜像" >&2; return 1; }
  zstd -dcq "$dir/$file" | tar -xf - -C "$tmp" "blobs/sha256/${CADDY_IMAGE_ID#sha256:}"
  [[ $(jq -r '.os + "/" + .architecture' "$tmp/blobs/sha256/${CADDY_IMAGE_ID#sha256:}") == linux/amd64 ]] || { rm -rf "$tmp"; echo "$file 不是 linux/amd64" >&2; return 1; }
  rm -rf "$tmp"
}
if [[ ! -f $dir/caddy.json ]]; then
  [[ $(docker image inspect --format '{{.Id}}' "$CADDY_IMAGE") == "$CADDY_IMAGE_ID" ]] || die "$CADDY_IMAGE 的 ID 不是 $CADDY_IMAGE_ID"
  [[ $(docker image inspect --format '{{json .RepoDigests}}' "$CADDY_IMAGE") == *"@${CADDY_SOURCE##*@}"* ]] || die "$CADDY_IMAGE 的来源 digest 不是 ${CADDY_SOURCE##*@}"
  mkdir -p "$dir"
  rm -f "$dir/.$file.new"
  docker save "$CADDY_IMAGE_ID" | node "$P/workstation/service/adapters/oci-fixup.mjs" --quiet | zstd -q -19 -T0 -o "$dir/.$file.new" ||
    die 'docker save caddy 失败'
  raw=$(zstd -dcq "$dir/.$file.new" | wc -c)
  jq -n --arg file "$file" --argjson size "$(stat -c %s "$dir/.$file.new")" --arg sha "$(sha256sum "$dir/.$file.new" | cut -d ' ' -f1)" \
    --argjson raw "$raw" --arg id "$CADDY_IMAGE_ID" --arg source "$CADDY_SOURCE" \
    '{file: $file, size: $size, sha256: $sha, rawSize: $raw, imageId: $id, source: $source}' > "$dir/.caddy.json.new"
  chmod 0444 "$dir/.$file.new"
  mv -T "$dir/.$file.new" "$dir/$file"
  mv -T "$dir/.caddy.json.new" "$dir/caddy.json"
  say "新存档 $dir/$file"
fi
archive_ok || die "Caddy 存档不可用"
rm -rf "$W/caddy"
mkdir -p "$W/caddy"
link_into "$dir/$file" "$W/caddy/$file" || die "W/caddy/$file 没能链接或复制成存档的字节"
cp "$dir/caddy.json" "$W/caddy/caddy.json"
jq -c . "$W/caddy/caddy.json"
