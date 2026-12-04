#!/usr/bin/env bash
# smoke-<arch>: the online-upgrade smoke (lib/smoke/smoke.py + ui-check.mjs), before publish: it serves the signed
# W/release (and preflight's W/channel-before copy) from a local staging channel, never touches /bundle/dev2, and a
# failure stops the run before anything is published. The start image is the last full
# release's <arch> image (seed FULL_VERSION, its ID checked against the record); once that is M or later, the last
# dev.22–25 image (common.sh LEGACY_*), so the hops replay a dev.22–25 host's way through /bundle/dev2. A staging Caddy
# on a private network serves W/smoke-stage/<arch> as /bundle/dev2/<arch>; a channel.json with the real dev public key
# points the image at it.
# Hops, each published to the staging channel then installed online: what /bundle/dev2 served before this release
# (W/channel-before/<arch>) when that is not the start image's seed, then this release (W/release/dev2/<arch>).
# Names start with PFX<arch> (network, stage, station, volumes); removed at the end.
# Last, an old host's migration entry (12-03; from dev.27 the image layer, lane IMGUPD; transition code, deleted with the
# legacy images): the same volumes in a new container without the staging channel.json — the image's own, naming the old
# server — and with the Linux installer's host directories must report a legacy image (GET /api/host/image) with the
# migration due, and the page's Settings → 主机 must show 「旧版镜像」 (smoke.py, lib/smoke/legacy-image-check.mjs).
# This is the old-format path (dev.22–25 images and /bundle/dev2): it serves W/release/dev2, package.mjs's legacy/ double
# of this release. A start image of M or later (label ai.silgrid.polyforge.base) updates from the distribution channel
# instead: smoke-bundle (msmoke.py channel-upgrade against this release's real envelope) covers it; refused here.
# Usage: smoke.sh amd64|arm64
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
arch=${1:-}
case $arch in arm64|amd64) ;; *) die 'usage: smoke.sh amd64|arm64' ;; esac

image_var=FULL_IMAGE_$arch id_var=FULL_IMAGE_ID_$arch boot=${FULL_VERSION:-<last-full 版本>}
# After M the last full image is M's (distribution channel): the old-format path starts from the last dev.22–25 image.
if [[ -n ${FULL_VERSION:-} ]] && (( $(version_cmp "$FULL_VERSION" "$LEGACY_VERSION") > 0 )); then
  image_var=LEGACY_IMAGE_$arch id_var=LEGACY_IMAGE_ID_$arch boot=$LEGACY_VERSION
fi
image=${!image_var:-<last-full $arch 镜像>}
prefix=$PFX$arch
net=$prefix-net
stage=$prefix-stage
stage_dir=$W/smoke-stage/$arch
check "$image 是记录的 ${!id_var:-?}" test "$(dryval x docker image inspect --format '{{.Id}}' "$image")" = "$(dryval x echo "${!id_var:-}")"
# shellcheck disable=SC2016  # expanded by bash -c
check "$image 是 dev.22–25 镜像（老格式频道；M 起的起点镜像走分发频道，本冒烟未接）" \
  bash -c '[[ $DRY == 1 || -z $(docker image inspect --format "{{json .Config.Labels}}" "$1" | jq -r ".[\"ai.silgrid.polyforge.base\"] // empty") ]]' _ "$image"
check "$arch 发布物验签" manifest_verified "$PUBKEY" "$W/release/$CHANNEL/$arch"
hops=()
before=$(dryval '<preflight 记录的 dev2 当前版本>' manifest_version "$W/channel-before/$arch")
if dry; then
  note "若 W/channel-before/$arch 的版本（发布前 dev2）≠ $boot，先加一跳 <它>=W/channel-before/$arch"
elif [[ -n $(extra_hop "$boot" "$before" "$VERSION") ]]; then
  manifest_verified "$PUBKEY" "$W/channel-before/$arch" || die "频道快照 $arch 验签失败"
  hops+=(--hop "$before=$W/channel-before/$arch")
fi
hops+=(--hop "$VERSION=$W/release/$CHANNEL/$arch")
if ! dry; then
  cleanup_prefix "$prefix-"
  trap 'cleanup_prefix "$prefix-"' EXIT
fi
run rm -rf "$stage_dir"
run mkdir -p "$stage_dir" "$W/smoke-shots" "$W/smoke-channels"
run docker network create "$net"
run docker run --detach --name "$stage" --network "$net" \
  --mount "type=bind,src=$W/smoke-stage,dst=/srv/bundle/$CHANNEL,readonly" "$CADDY_IMAGE" caddy file-server --root /srv --listen :8080
note "W/smoke-channels/$arch.json ← {origin: http://$stage:8080, path: /bundle/$CHANNEL, publicKeyPem: 频道公钥}；等 staging 就绪"
if ! dry; then
  jq -n --arg origin "http://$stage:8080" --arg path "/bundle/$CHANNEL" --rawfile key "$PUBKEY" \
    '{origin:$origin,path:$path,publicKeyPem:$key}' > "$W/smoke-channels/$arch.json"
  chmod 0644 "$W/smoke-channels/$arch.json"
  printf '%s\n' "$arch" > "$stage_dir/ready.txt"
  ready=0
  for _ in $(seq 50); do
    if [[ $(docker exec "$stage" wget -qO- "http://127.0.0.1:8080/bundle/$CHANNEL/$arch/ready.txt" 2> /dev/null) == "$arch" ]]; then ready=1; break; fi
    sleep 0.2
  done
  (( ready )) || die 'staging 没有就绪'
  say "staging http://$stage:8080/bundle/$CHANNEL/$arch；$image 从 $boot 起，跳 ${hops[*]}"
fi
run_to "$L/smoke-$arch.log" flock "$HEAVY_LOCK" python3 -I "$LIB/smoke/smoke.py" "$image" --boot "$boot" "${hops[@]}" \
  --stage-dir "$stage_dir" --stage "$stage" --network "$net" --prefix "$prefix" \
  --channel-json "$W/smoke-channels/$arch.json" --platform "linux/$arch" --ui-check "$LIB/smoke/ui-check.mjs" \
  --legacy-image-check "$LIB/smoke/legacy-image-check.mjs" --legacy-origin "$ORIGIN" \
  --client-dir "$W/source/client" --shot "$W/smoke-shots/$arch"
dry || grep -E '^PASS' "$L/smoke-$arch.log" | cut -c1-200
