#!/usr/bin/env bash
# publish-legacy: the old-format double of this release (package.mjs's legacy/ three files, hard-linked as
# W/release/dev2/<arch>/{bundle-<v>-<arch>.zip, manifest.json, manifest.sig}) into public/bundle/dev2/<arch> (served by
# pf286-dev-bundle-http as /bundle/dev2: dev.22–25 images update from there and get this release's station with their migration
# entry: M-design §5; from dev.27 Settings → 主机「旧版镜像」), then checked online. Transition: dropped from the plan once DEV2_FROZEN is set (common.sh). /bundle/dev is asserted to be DEV_FROZEN (files, signatures, online) before and after.
# Per arch: the channel must be older than VERSION (publish) or already serve these very bytes (a resumed publish:
# skip); the same version with other bytes, or a newer one, is refused. Order: ZIP, then sig, then manifest, each a
# staging name and an atomic mv -T, so the manifest names a ZIP that is already there.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dev_online() {   # /bundle/dev online: DEV_FROZEN, the bytes of the local files
  local arch tmp
  tmp=$(mktemp -d)
  for arch in "${ARCHES[@]}"; do
    curl -fsS --max-time 10 -o "$tmp/manifest.json" "$ORIGIN/bundle/dev/$arch/manifest.json" || { rm -rf "$tmp"; echo "取不到 /bundle/dev/$arch"; return 1; }
    cmp -s "$tmp/manifest.json" "$PUBLIC/bundle/dev/$arch/manifest.json" || { rm -rf "$tmp"; echo "/bundle/dev/$arch 在线内容与文件不同"; return 1; }
    [[ $(jq -r .version "$tmp/manifest.json") == "$DEV_FROZEN" ]] || { rm -rf "$tmp"; echo "/bundle/dev/$arch 在线不是 $DEV_FROZEN"; return 1; }
  done
  rm -rf "$tmp"
}
check "发布前 /bundle/dev 仍是 $DEV_FROZEN（文件、签名）" assert_dev_frozen "$PUBLIC" "$PUBKEY"
check "发布前 /bundle/dev 仍是 $DEV_FROZEN（在线）" dev_online
declare -A action
for arch in "${ARCHES[@]}"; do
  release=$W/release/$CHANNEL/$arch
  check "$arch 发布物验签" manifest_verified "$PUBKEY" "$release"
  check "$arch 发布物是 $VERSION" test "$(dryval "$VERSION" jq -r .version "$release/manifest.json")" = "$VERSION"
  action[$arch]=$(dryval publish publish_action "$PUBLIC/bundle/$CHANNEL/$arch" "$release" "$VERSION") || die "$arch 不能发布"
  note "$arch：/bundle/$CHANNEL/$arch 当前 $(manifest_version "$PUBLIC/bundle/$CHANNEL/$arch" 2> /dev/null || echo '?') → $VERSION"
done
for arch in "${ARCHES[@]}"; do
  release=$W/release/$CHANNEL/$arch
  dest=$PUBLIC/bundle/$CHANNEL/$arch
  if [[ ${action[$arch]} == skip ]]; then say "$arch：已是同样的 $VERSION 字节（续跑），跳过"; continue; fi
  for item in "bundle-$VERSION-$arch.zip" manifest.sig manifest.json; do
    run install -m 0644 "$release/$item" "$dest/.$item.staging"
    run mv -T "$dest/.$item.staging" "$dest/$item"
  done
  dry || say "$arch：已发布 $VERSION"
done
check "发布后 /bundle/dev 仍是 $DEV_FROZEN（文件、签名）" assert_dev_frozen "$PUBLIC" "$PUBKEY"
check "发布后 /bundle/dev 仍是 $DEV_FROZEN（在线）" dev_online
check '没有残留的 staging 文件' test -z "$(dryval '' find "$PUBLIC/bundle/$CHANNEL" -name '.*.staging')"

# Online: both channels serve the local bytes, the downloaded manifest verifies, the downloaded ZIP has its sha256.
note "在线核对：curl $ORIGIN/bundle/{dev,$CHANNEL}/{arm64,amd64}/{manifest.json,manifest.sig,<archive>}，与本地逐字节相同，下载件验签、ZIP sha256 与 manifest 一致"
if dry; then exit 0; fi
online=$(mktemp -d)
trap 'rm -rf "$online"' EXIT
for arch in "${ARCHES[@]}"; do
  for channel in dev "$CHANNEL"; do
    if [[ $channel == dev ]]; then local_dir=$PUBLIC/bundle/dev/$arch want=$DEV_FROZEN; else local_dir=$W/release/$CHANNEL/$arch want=$VERSION; fi
    rm -f "$online"/*
    curl -fsS --max-time 10 -o "$online/manifest.json" "$ORIGIN/bundle/$channel/$arch/manifest.json"
    curl -fsS --max-time 10 -o "$online/manifest.sig" "$ORIGIN/bundle/$channel/$arch/manifest.sig"
    cmp "$online/manifest.json" "$local_dir/manifest.json"
    cmp "$online/manifest.sig" "$local_dir/manifest.sig"
    manifest_verified "$PUBKEY" "$online" || die "在线 $channel/$arch 验签失败"
    [[ $(jq -r .version "$online/manifest.json") == "$want" ]] || die "在线 $channel/$arch 不是 $want"
    archive=$(jq -r .archive "$online/manifest.json")
    curl -fsS --max-time 120 -o "$online/$archive" "$ORIGIN/bundle/$channel/$arch/$archive"
    [[ $(sha256sum "$online/$archive" | cut -d ' ' -f1) == $(jq -r .sha256 "$online/manifest.json") ]] || die "在线 $channel/$arch ZIP 的 sha256 不符"
    printf '%s\t%s\tonline-sig=ok online-sha256=ok\n' "$channel/$arch" "$(jq -r '[.version,.archive,.sha256,.size]|@tsv' "$online/manifest.json")"
  done
done
