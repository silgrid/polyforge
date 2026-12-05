#!/usr/bin/env bash
# preflight: everything this run relies on, checked before anything is built or published.
#  - the release worktree: this kit's checkout (common.sh REPO) clean (no change, no untracked file), HEAD detached
#    (README: 发布 worktree), HEAD = --commit when given: the commit the freeze archives (plan-repo §3 10, §4);
#  - tools; xtrace off; the signing key a regular 0600 file (its mode only: the key is not read here); the public key's
#    key id under the channel's name is DEV_KEY_ID (the keyId every host image's channel.json carries, M-design §3.3);
#  - /bundle/dev still DEV_FROZEN (files, signatures, online); /bundle/dev2 frozen: both its arches still DEV2_FROZEN
#    (files), or not frozen (DEV2_FROZEN empty: this release is double-published there in the old format); VERSION
#    strictly newer than both its arches (files), the online channel serving the same bytes as the files;
#  - the distribution channel: DIST_CHANNEL given, VERSION newer than every live series and the index in the mirror;
#    a real run also asks the VM (read only, the publishing account's forced command): helpers = kit, no lock, mirror = VM, TLS ≥ 14 days;
#  - full: Caddy pinned consistently (CADDY_IMAGE's local ID = CADDY_IMAGE_ID, its repo digest = CADDY_SOURCE's, the
#    archived file's record = both; compose.linux.yaml names no digest of its own any more), base image B archived or
#    buildable, the checkout's channel/envelope.mjs, site/build.mjs, kiri/base;
#  - the last release / last full release recorded in the state (the smoke's start image);
#  - the external fixtures (Playwright browsers, GTK libraries, certutil; full: rcodesign, Kiri runtime);
#  - full: none of this version's image tags exists yet;
#  - W/channel-before/<arch>: a verified copy of what /bundle/dev2 serves now (the old-format smoke's intermediate hop,
#    mac's UPGRADE.md {{VIA}}).
# A dry run evaluates the local, read-only checks (no network, no Docker) and prints what a real run would find.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

problems=0
verdict() {   # verdict WHAT CMD...: a dry run reports, a real run stops at the first failure
  local what=$1 out
  shift
  if out=$("$@" 2>&1); then
    dry && printf '    ✓ %s\n' "$what"
  else
    if dry; then printf '    ✗ %s（%s）\n' "$what" "${out:-失败}"; problems=$((problems + 1)); else die "$what：${out:-失败}"; fi
  fi
  return 0
}
has_tools() { local t; for t in "$@"; do command -v "$t" > /dev/null || { echo "缺少 $t"; return 1; }; done; }
key_safe() { [[ -f $KEY && ! -L $KEY && $(stat -c %a "$KEY") == 600 ]] || { echo "$KEY 必须是 0600 普通文件"; return 1; }; }
exists_all() { local p; for p in "$@"; do [[ -e $p ]] || { echo "缺 $p"; return 1; }; done; }
key_is_dev() {
  local got
  got=$(key_id "$PUBKEY" "$DIST_CHANNEL")
  [[ $got == "$DEV_KEY_ID" ]] || { echo "公钥的 key id 是 $got，镜像 channel.json 要求 $DEV_KEY_ID"; return 1; }
}
deps_intact() {
  exists_all "$DEPS/SHA256SUMS" "$DEPS/SYMLINKS.txt" "$PLAYWRIGHT_BROWSERS_PATH" "${DESKTOP_LIBS%%:*}" "${DESKTOP_LIBS#*:}" \
    "$RCODESIGN" "$DMG_TOOLS/dmg" "$DMG_TOOLS/hfsplus" "$DMG_TOOLS/mkfs.hfsplus" "$KIRI_RUNTIME_ARCHIVE" "$CERTUTIL" \
    "$TS_E2E_MIRROR/stable.json" \
    "$TS_E2E_HEADSCALE" || return 1
  (cd "$DEPS" && sha256sum --quiet -c SHA256SUMS) || { echo "$DEPS 的 sha256 核对失败"; return 1; }
  cmp -s "$DEPS/SYMLINKS.txt" <(cd "$DEPS" && find . -type l -printf 'symlink %p -> %l\n' | LC_ALL=C sort) ||
    { echo "$DEPS 的符号链接与 SYMLINKS.txt 不同"; return 1; }
}
state_full() {
  local arch
  [[ -n ${FULL_VERSION:-} && -d ${FULL_RUN:-/nonexistent} ]] || { echo "缺 $STATE_DIR/last-full.env（首次请用 lib/seed-state.sh）"; return 1; }
  for arch in "${ARCHES[@]}"; do
    local image=FULL_IMAGE_$arch id=FULL_IMAGE_ID_$arch
    [[ -n ${!image:-} && ${!id:-} == sha256:* ]] || { echo "last-full.env 缺 $image/$id"; return 1; }
  done
}
dev2_open() {   # /bundle/dev2 is not frozen: this release goes there too (and the plan has publish-legacy)
  [[ -z $DEV2_FROZEN ]] || { echo "DEV2_FROZEN=$DEV2_FROZEN：dev2 已冻结，计划不含 publish-legacy"; return 1; }
}
# mirror_newer: VERSION is newer than every live pointer and the index of DIST_CHANNEL in the mirror (stage refuses too).
mirror_newer() {
  local v
  [[ -d $MIRROR_ROOT ]] || { echo "没有镜像目录 $MIRROR_ROOT"; return 1; }
  for v in $(node "$STAGE_MJS" retain --root "$MIRROR_ROOT" --channel "$DIST_CHANNEL" | jq -r '.live[]'); do
    node -e 'import(process.argv[1]).then(m => process.exit(m.versionCmp(process.argv[2], process.argv[3]) > 0 ? 0 : 1))' \
      "$STAGE_MJS" "$VERSION" "$v" || { echo "频道 $DIST_CHANNEL 已有上线版本 $v，不比它新"; return 1; }
  done
}
online_same() {   # the online channel serves the local files' bytes (manifest, sig) for dev and dev2
  local channel arch item tmp
  tmp=$(mktemp -d)
  for channel in dev "$CHANNEL"; do
    for arch in "${ARCHES[@]}"; do
      for item in manifest.json manifest.sig; do
        curl -fsS --max-time 10 -o "$tmp/$item" "$ORIGIN/bundle/$channel/$arch/$item" || { rm -rf "$tmp"; echo "取不到 $channel/$arch/$item"; return 1; }
        cmp -s "$tmp/$item" "$PUBLIC/bundle/$channel/$arch/$item" || { rm -rf "$tmp"; echo "在线 $channel/$arch/$item 与本地文件不同"; return 1; }
      done
    done
  done
  rm -rf "$tmp"
}
vm_ready() {   # read only: status of the VM against the kit and the mirror (publish-vm checks the same again)
  local tmp h
  tmp=$(mktemp -d)
  pub_ssh status --json --verify > "$tmp/vm.json" || { rm -rf "$tmp"; echo "取不到 VM 状态（$PUB_USER）"; return 1; }
  pfc_at "$MIRROR_ROOT" status --json --verify > "$tmp/mirror.json"
  for h in pf-channel pf-channel-ssh; do
    [[ $(jq -r --arg h "$h" '.helpers[$h]' "$tmp/vm.json") == "$(sha256sum "$VM_KIT/files/$h" | cut -d ' ' -f1)" ]] ||
      { rm -rf "$tmp"; echo "VM 上的 $h 与 kit 不同"; return 1; }
  done
  [[ $(jq -r .lock "$tmp/vm.json") == free && $(jq -r .ledger.append_only "$tmp/vm.json") == true ]] ||
    { rm -rf "$tmp"; echo 'VM 锁被占或 ledger 不是 append-only'; return 1; }
  [[ $(channel_view "$tmp/vm.json" "$DIST_CHANNEL") == "$(channel_view "$tmp/mirror.json" "$DIST_CHANNEL")" ]] ||
    { rm -rf "$tmp"; echo "VM 的 $DIST_CHANNEL 与镜像目录不一致"; return 1; }
  echo "VM 磁盘 $(jq -r .disk_used_pct "$tmp/vm.json")%"
  rm -rf "$tmp"
}
tls_days() {   # both sites' certificates are valid for 14 more days
  local host
  for host in "${DL_ORIGIN#https://}" "${SITE_ORIGIN#https://}"; do
    openssl s_client -connect "$host:443" -servername "$host" < /dev/null 2> /dev/null | openssl x509 -noout -checkend 1209600 > /dev/null ||
      { echo "$host 的证书 14 天内到期或取不到"; return 1; }
  done
}
caddy_pinned() {   # local image, its repo digest, the archived record (when present) all name the same Caddy
  local id digests record
  id=$(docker image inspect --format '{{.Id}}' "$CADDY_IMAGE") || { echo "本机没有 $CADDY_IMAGE"; return 1; }
  [[ $id == "$CADDY_IMAGE_ID" ]] || { echo "$CADDY_IMAGE 的 ID 是 $id，钉值 $CADDY_IMAGE_ID"; return 1; }
  digests=$(docker image inspect --format '{{json .RepoDigests}}' "$CADDY_IMAGE")
  [[ $digests == *"@${CADDY_SOURCE##*@}"* ]] || { echo "$CADDY_IMAGE 的 RepoDigests $digests 不含 ${CADDY_SOURCE##*@}"; return 1; }
  record=$ARTIFACTS/caddy/caddy.json
  if [[ -f $record ]]; then
    [[ $(jq -r .imageId "$record") == "$CADDY_IMAGE_ID" && $(jq -r .source "$record") == "$CADDY_SOURCE" ]] ||
      { echo "$record 与钉值不同"; return 1; }
  fi
}
caddy_static() {   # without Docker: the record (if any) and compose.linux.yaml carry no other digest
  local record=$ARTIFACTS/caddy/caddy.json
  if [[ -f $record ]]; then
    [[ $(jq -r .imageId "$record") == "$CADDY_IMAGE_ID" && $(jq -r .source "$record") == "$CADDY_SOURCE" ]] ||
      { echo "$record 与钉值不同"; return 1; }
  fi
  if grep -Eo 'sha256:[0-9a-f]{64}' "$APPS/workstation/compose.linux.yaml" | grep -vxF "sha256:${CADDY_SOURCE##*@sha256:}" | grep -q .; then
    echo "compose.linux.yaml 写着别的 caddy digest"; return 1
  fi
}
base_ok() {   # B archived for both arches (then its blobs and record are checked) or not yet (the base step builds it)
  local arch dir
  for arch in "${ARCHES[@]}"; do
    dir=$(base_dir "$arch")
    [[ -e $dir ]] || continue
    [[ -f $dir/base.json && -n $(oci_digest "$dir/oci") ]] || { echo "$dir 不完整（base.json、oci/index.json）"; return 1; }
    [[ $(jq -r .manifestDigest "$dir/base.json") == "$(oci_digest "$dir/oci")" ]] || { echo "$dir 的 base.json 与 oci 不符"; return 1; }
    [[ $(jq -r .level "$dir/base.json") == "$BASE_LEVEL" ]] || { echo "$dir 的 level 不是 $BASE_LEVEL"; return 1; }
  done
  echo "B：$(for arch in "${ARCHES[@]}"; do [[ -e $(base_dir "$arch") ]] && printf '%s 已存档 ' "$arch" || printf '%s 待构建 ' "$arch"; done)"
}
no_image_tags() {
  local arch
  for arch in "${ARCHES[@]}"; do
    if docker image inspect "$(host_tag "$arch")" > /dev/null 2>&1; then echo "镜像 $(host_tag "$arch") 已存在（同号不覆盖；若是本版本中断的运行，请 --resume）"; return 1; fi
  done
}
apk_source_ok() {   # app/full: a pinned APK carries its source archive (android-pin.sh's 4th argument, lane TESTA)
  local rec=$ARTIFACTS/android/$VERSION/android.json
  [[ -e $rec ]] || { echo "本版本没有 APK（$rec 不存在）：不发 android"; return 0; }
  if ! jq -e '.sourceSha256 | type == "string" and test("^[0-9a-f]{64}$")' "$rec" > /dev/null ||
     [[ ! -f $ARTIFACTS/android/$VERSION/android-src.tar.gz ]]; then
    echo "$rec 没有源码存档：用 lib/android-pin.sh <APK> $VERSION <sha256> <构建它的 V/android> 重新 pin（android-smoke 的同源核对要它）"; return 1
  fi
  echo "APK 带源码存档（sourceSha256 $(jq -r '.sourceSha256[0:12]' "$rec")…）"
}
m_image_ok() {   # smoke-bundle's M start image (common.sh M_*) is here with its recorded ID
  [[ $(docker image inspect --format '{{.Id}}' "$M_IMAGE_amd64" 2> /dev/null) == "$M_IMAGE_ID_amd64" ]] || { echo "$M_IMAGE_amd64 不在或 ID 不是 $M_IMAGE_ID_amd64"; return 1; }
}
mac_archive_ok() {   # app: the last image release's Mac export is archived, intact and seedless (stage0 ≥ 2)
  local dir
  dir=$(mac_base_dir "${FULL_VERSION:-?}")
  [[ -f $dir/base.json && -f $dir/base.tar.zst ]] || { echo "$dir 没有 base.json/base.tar.zst（先发一次 image 或 full）"; return 1; }
  [[ $(sha256sum "$dir/base.tar.zst" | cut -d ' ' -f1) == "$(jq -r .sha256 "$dir/base.json")" ]] || { echo "$dir 的 base.tar.zst 与 base.json 不符"; return 1; }
  jq -e '.stage0 >= 2' "$dir/base.json" > /dev/null || { echo "$dir 的镜像不是无种子镜像（stage0 < 2）"; return 1; }
  echo "Mac 镜像存档 $dir（$(jq -r '"\(.version) L\(.level) stage0 \(.stage0)"' "$dir/base.json")）"
}
images_recorded() {
  local arch image id
  for arch in "${ARCHES[@]}"; do
    image=FULL_IMAGE_$arch id=FULL_IMAGE_ID_$arch
    [[ $(docker image inspect --format '{{.Id}}' "${!image}" 2> /dev/null) == "${!id}" ]] || { echo "${!image} 不在或 ID 不是记录的 ${!id}"; return 1; }
  done
}

say "运行 $MODE $VERSION（$TAG，Docker 前缀 $PFX，频道 ${DIST_CHANNEL:-?}），W=$W"
head=$(release_head 2> /dev/null || echo '?')
say "发布提交：$REPO 的 HEAD $head（$(git -C "$REPO" log -1 --format=%s 2> /dev/null || echo '?')）"
verdict '发布 worktree 干净（没有改动、没有未跟踪文件）' checkout_clean
verdict 'HEAD 是 detached（专用发布 worktree，README：发布 worktree）' checkout_detached
[[ -z $WANT_COMMIT ]] || verdict "HEAD = --commit $WANT_COMMIT" head_is "$WANT_COMMIT"
verdict '工具齐全' has_tools jq openssl node npm flock rsync unzip curl python3 sha256sum git tar xvfb-run docker unshare ip ssh zstd
! in_plan "$MODE" pf || verdict '工具齐全（pf 从提交编译）' has_tools go make
verdict 'xtrace 关闭' test "${-//[^x]/}" = ''
verdict '签名私钥是 0600 普通文件（只看权限，不读内容）' key_safe
verdict '公钥可读' test -r "$PUBKEY"
verdict "分发频道已给出（--channel）：${DIST_CHANNEL:-无}" dist_check "$DIST_CHANNEL" "$DIST_KEY_NAME" "$DIST_PUBKEY"
verdict "公钥的 key id 是 $DEV_KEY_ID（镜像 channel.json 的 keyId）" key_is_dev
verdict "版本 $VERSION 属于 $LINE 线" version_in_line "$VERSION"
verdict "提交的产品树（apps/）有 client/、workstation/、site/ 与根锁文件" exists_all "$REPO/package-lock.json" "$APPS/client/package.json" \
  "$APPS/workstation/bundle/package.mjs" "$APPS/workstation/launcher/supervise.mjs" "$APPS/workstation/boot/bootloader.mjs" \
  "$APPS/workstation/channel/envelope.mjs" "$APPS/site/build.mjs" "$APPS/workstation/kiri/base/Containerfile" \
  "$APPS/workstation/kiri/export-base.mjs"
verdict "依赖 deps/ 与其 SHA256SUMS、SYMLINKS.txt 一致（Playwright、GTK/linux-libs、rcodesign、DMG 工具、Kiri 运行时、certutil、对外访问 e2e 的 Tailscale 镜像与 Headscale）" deps_intact
[[ $MODE == bundle ]] || verdict 'full 夹具：DinD Dockerfile' exists_all "$LIB/smoke/ssh/dind/Dockerfile"
verdict "/bundle/dev 仍是 $DEV_FROZEN（文件、签名）" assert_dev_frozen "$PUBLIC" "$PUBKEY"
if [[ -n $DEV2_FROZEN ]]; then   # transition: the unfrozen branch and dev2_open go with DEV2_FROZEN (common.sh)
  verdict "/bundle/$CHANNEL 已冻结在 $DEV2_FROZEN（两个架构的文件）：本版本不双发老格式" assert_dev2_frozen "$PUBLIC"
else
  verdict "/bundle/$CHANNEL 未冻结（DEV2_FROZEN 为空）：本版本双发老格式" dev2_open
fi
! in_plan "$MODE" publish-legacy || verdict "本版本的 Bundle 还能给 /bundle/$CHANNEL 的老运行时（dev.22–25）" dev2_takes_bundle "$APPS"
verdict "版本 $VERSION 新于 /bundle/$CHANNEL 当前版本（文件）" assert_newer_than_channel "$PUBLIC" "$VERSION"
verdict "版本 $VERSION 新于频道 ${DIST_CHANNEL:-?} 的全部上线系列（镜像目录 $MIRROR_ROOT）" mirror_newer
verdict '上次 full 发布的状态（冒烟起点镜像）' state_full
verdict "Bundle 的 requires.base $BUNDLE_REQUIRES_BASE ≤ 镜像 level $BASE_LEVEL（level-1 主机照常收到）" test "$BUNDLE_REQUIRES_BASE" -le "$BASE_LEVEL"
[[ $MODE != app ]] || verdict '上次镜像发布的 Mac 镜像存档（app 用它打包）' mac_archive_ok
! stages_kind "$MODE" android || verdict 'Android APK 与其源码存档（只随 app/full 发布）' apk_source_ok
if builds_images "$MODE"; then
  verdict "caddy 钉值一致（记录 $ARTIFACTS/caddy/caddy.json、compose.linux.yaml 无别的 digest）" caddy_static
  verdict "基础镜像 B（level $BASE_LEVEL）存档完整或待构建" base_ok
fi
if dry; then
  note "在线核对：curl $ORIGIN/bundle/{dev,$CHANNEL}/{arm64,amd64}/manifest.{json,sig} 与本地文件逐字节相同"
  note "VM（只读，$PUB_USER）：status --json --verify；helper sha = kit、无锁、ledger +a、$DIST_CHANNEL 与镜像目录一致；dl 与主页证书 ≥ 14 天"
  note "Docker：docker info；记录的起点镜像 ID：${FULL_IMAGE_amd64:-<last-full 缺>} ${FULL_IMAGE_ID_amd64:-}；$CADDY_IMAGE = $CADDY_IMAGE_ID、RepoDigests 含 ${CADDY_SOURCE##*@}"
  [[ $MODE == bundle ]] || note "full：$(host_tag '{arm64,amd64}') 尚不存在；$SSHD_IMAGE 在本机；docker buildx 可用"
  for arch in "${ARCHES[@]}"; do
    note "频道快照：$PUBLIC/bundle/$CHANNEL/$arch/{manifest.json,manifest.sig,bundle-<当前>-$arch.zip} → $W/channel-before/$arch/（验签、核 sha）"
  done
  (( problems == 0 )) || say "    !! 实跑时 preflight 会在上面 ✗ 的项失败（$problems 项）"
  exit 0
fi

verdict '在线频道与本地文件一致（dev、dev2）' online_same
verdict "VM 与 kit、镜像目录一致（只读）" vm_ready
verdict "dl 与主页证书 ≥ 14 天" tls_days
verdict 'Docker 可用' docker info --format '{{.ServerVersion}}'
verdict "$CADDY_IMAGE 在本机，ID 与来源 digest 是钉值" caddy_pinned
verdict '起点镜像在本机且 ID 与记录一致' images_recorded
! in_plan "$MODE" smoke-bundle || verdict "smoke-bundle 的 M 起点镜像 $M_IMAGE_amd64 在本机且 ID 一致" m_image_ok
if builds_images "$MODE"; then
  verdict 'docker buildx 可用' docker buildx version
  verdict "$SSHD_IMAGE 在本机" docker image inspect "$SSHD_IMAGE"
  verdict "本版本镜像 tag 尚不存在" no_image_tags
fi

# What /bundle/dev2 serves now, copied and verified: the smoke's intermediate hop when it is not the start image's seed.
for arch in "${ARCHES[@]}"; do
  src=$PUBLIC/bundle/$CHANNEL/$arch
  dst=$W/channel-before/$arch
  rm -rf "$dst"
  mkdir -p "$dst"
  cur=$(manifest_version "$src")
  archive=$(jq -r .archive "$src/manifest.json")
  cp -p "$src/manifest.json" "$src/manifest.sig" "$src/$archive" "$dst/"
  manifest_verified "$PUBKEY" "$dst" || die "频道快照 $arch 验签失败"
  [[ $(sha256sum "$dst/$archive" | cut -d ' ' -f1) == $(jq -r .sha256 "$dst/manifest.json") ]] || die "频道快照 $arch 的 ZIP sha 不符"
  say "/bundle/$CHANNEL/$arch 当前 $cur（$archive），已复制到 $dst"
done
say "preflight 通过"
