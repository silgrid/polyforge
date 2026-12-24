#!/usr/bin/env bash
# preflight: everything this run relies on, checked before anything is built or published.
#  - the release worktree: this kit's checkout (common.sh REPO) clean (no change, no untracked file), HEAD detached
#    (README: 发布 worktree), HEAD = --commit when given: the commit the freeze archives (plan-repo §3 10, §4);
#  - the local gate: the repository's pinned public key (tools/gate/release-public.pem) is the release signing key's,
#    and HEAD has a signed gate result that verifies with it, with every group a release needs and every item 0,
#    none flaky unless VERSION is a dev version (common.sh gate_result_check); a rehearsal only reports it;
#  - tools; xtrace off; the signing key a regular 0600 file (its mode only: the key is not read here); the public key's
#    key id under the key name dev is DEV_KEY_ID (the keyId the clients pin);
#  - the distribution channel: DIST_CHANNEL given, VERSION newer than every live series and the index in the mirror;
#    a real run also asks the VM (read only, the publishing account's forced command): helpers = kit, no lock, mirror = VM, TLS ≥ 14 days;
#    a rehearsal asks nothing online (its key is the run's throwaway one, its channel test);
#  - the checkout's packers and signers (bundle/native-package.mjs, native-envelope.mjs, lib/envelope.mjs, site/build.mjs, the client's
#    package scripts);
#  - the external fixtures (Playwright browsers, GTK libraries, certutil, rcodesign, DMG tools);
#  - host/full: an arm64 container runs (uname -m = aarch64: binfmt's qemu-aarch64 is registered for the shared AIHub's
#    arm64 image) and docker buildx is there; host-smoke can start a privileged container.
# A dry run evaluates the local, read-only checks (no network, no Docker) and prints what a real run would find.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

problems=0
ARM64_PROBE=debian:bookworm-slim   # deploy/Dockerfile's base: the shared AIHub's arm64 image needs it anyway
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
key_safe() { [[ -f $DIST_KEY && ! -L $DIST_KEY && $(stat -c %a "$DIST_KEY") == 600 ]] || { echo "$DIST_KEY 必须是 0600 普通文件"; return 1; }; }
exists_all() { local p; for p in "$@"; do [[ -e $p ]] || { echo "缺 $p"; return 1; }; done; }
pinned_gate_key() {
  local got
  got=$(key_id "$GATE_PUBKEY" dev) && [[ $got == "$DEV_KEY_ID" ]] || { echo "$GATE_PUBKEY 的 key id 是 ${got:-读不出}"; return 1; }
}
key_is_dev() {
  local got want
  got=$(key_id "$DIST_PUBKEY" "$DIST_KEY_NAME") want=$(dist_key_id)
  [[ $got == "$want" ]] || { echo "公钥的 key id 是 $got，客户端要求 $want"; return 1; }
}
deps_intact() {
  exists_all "$DEPS/SHA256SUMS" "$DEPS/SYMLINKS.txt" "$PLAYWRIGHT_BROWSERS_PATH" "${DESKTOP_LIBS%%:*}" "${DESKTOP_LIBS#*:}" \
    "$RCODESIGN" "$DMG_TOOLS/dmg" "$DMG_TOOLS/hfsplus" "$DMG_TOOLS/mkfs.hfsplus" "$CERTUTIL" || return 1
  (cd "$DEPS" && sha256sum --quiet -c SHA256SUMS) || { echo "$DEPS 的 sha256 核对失败"; return 1; }
  cmp -s "$DEPS/SYMLINKS.txt" <(cd "$DEPS" && find . -type l -printf 'symlink %p -> %l\n' | LC_ALL=C sort) ||
    { echo "$DEPS 的符号链接与 SYMLINKS.txt 不同"; return 1; }
}
# The local preflight checks the mirror's series pointers; staging also checks the index.
mirror_newer() {
  local v
  [[ -d $MIRROR_ROOT ]] || { echo "没有镜像目录 $MIRROR_ROOT"; return 1; }
  for v in $(node "$STAGE_MJS" retain --root "$MIRROR_ROOT" --channel "$DIST_CHANNEL" | jq -r '.live[]'); do
    node --input-type=module -e 'const [, , stage, candidate, live] = process.argv;
      const { versionCmp } = await import(stage);
      process.exitCode = versionCmp(candidate, live) > 0 ? 0 : 1;' \
      _ "$STAGE_MJS" "$VERSION" "$v" || { echo "频道 $DIST_CHANNEL 已有上线版本 $v，不比它新"; return 1; }
  done
}
vm_ready() {   # read only: status of the VM against the kit and the mirror (publish-vm checks the same again)
  local tmp
  tmp=$(mktemp -d)
  pub_ssh status --json --verify > "$tmp/vm.json" || { rm -rf "$tmp"; echo "取不到 VM 状态（$PUB_USER）"; return 1; }
  pfc_at "$MIRROR_ROOT" status --json --verify > "$tmp/mirror.json"
  vm_helpers_current "$tmp/vm.json" 2>&1 || { rm -rf "$tmp"; return 1; }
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
apk_source_ok() {   # app/full: a pinned APK carries its source archive (android-pin.sh's 4th argument, lane TESTA)
  local rec=$ARTIFACTS/android/$VERSION/android.json
  [[ -e $rec ]] || { echo "本版本没有 APK（$rec 不存在）：不发 android"; return 0; }
  if ! jq -e '.sourceSha256 | type == "string" and test("^[0-9a-f]{64}$")' "$rec" > /dev/null ||
     [[ ! -f $ARTIFACTS/android/$VERSION/android-src.tar.gz ]]; then
    echo "$rec 没有源码存档：用 lib/android-pin.sh <APK> $VERSION <sha256> <构建它的 V/android> 重新 pin（android-smoke 的同源核对要它）"; return 1
  fi
  echo "APK 带源码存档（sourceSha256 $(jq -r '.sourceSha256[0:12]' "$rec")…）"
}

say "运行 $MODE $VERSION（$TAG，Docker 前缀 $PFX，频道 ${DIST_CHANNEL:-?}），W=$W"
head=$(release_head 2> /dev/null || echo '?')
say "发布提交：$REPO 的 HEAD $head（$(git -C "$REPO" log -1 --format=%s 2> /dev/null || echo '?')）"
verdict '发布 worktree 干净（没有改动、没有未跟踪文件）' checkout_clean
verdict 'HEAD 是 detached（专用发布 worktree，README：发布 worktree）' checkout_detached
verdict '没有等待拼接的片段（.polyforge/fragments.conf；README：发版前拼接）' fragments_assembled "$REPO" HEAD
[[ -z $WANT_COMMIT ]] || verdict "HEAD = --commit $WANT_COMMIT" head_is "$WANT_COMMIT"
verdict "钉住的门禁公钥是发版签名公钥（tools/gate/release-public.pem，key id $DEV_KEY_ID）" pinned_gate_key
if (( REHEARSAL )); then
  # a rehearsal publishes nothing: it reports a missing or bad gate result and goes on
  gate_result_check "$(release_head)" "$GATE_PUBKEY" "$VERSION" > /dev/null 2>&1 || say '演练：这个提交还没有有效的本地门禁签名结果（正式发布会拒绝）'
else
  verdict '提交有本地门禁的有效签名结果（tools/gate/gate.sh --release：全部项为 0；只有 dev 版收偶发项）' gate_result_check "$(release_head)" "$GATE_PUBKEY" "$VERSION"
fi
verdict '工具齐全' has_tools jq openssl node npm flock rsync unzip curl python3 sha256sum git tar xvfb-run docker unshare ip ssh zstd
! in_plan "$MODE" pf || verdict '工具齐全（pf 从提交编译）' has_tools go make
verdict 'xtrace 关闭' test "${-//[^x]/}" = ''
verdict '签名私钥是 0600 普通文件（只看权限，不读内容）' key_safe
verdict '公钥可读' test -r "$PUBKEY"
verdict "分发频道已给出（--channel）：${DIST_CHANNEL:-无}" dist_check "$DIST_CHANNEL" "$DIST_KEY_NAME" "$DIST_PUBKEY"
verdict "公钥的 key id 是 $(dist_key_id)（客户端钉住的 keyId）" key_is_dev
verdict "版本 $VERSION 属于 $LINE 线" version_in_line "$VERSION"
verdict "提交的产品树有 desktop/、station/、site/ 与根锁文件" exists_all "$REPO/package-lock.json" "$APPS/desktop/package.json" \
  "$APPS/desktop/scripts/package-linux.mjs" "$APPS/station/bundle/native-package.mjs" "$APPS/hostop/build.mjs" \
  "$NATIVE_ENVELOPE" "$LIB/envelope.mjs" "$APPS/site/build.mjs"
verdict "依赖 deps/ 与其 SHA256SUMS、SYMLINKS.txt 一致（Playwright、GTK/linux-libs、rcodesign、DMG 工具、certutil）" deps_intact
verdict "版本 $VERSION 新于频道 ${DIST_CHANNEL:-?} 的全部上线系列（镜像目录 $MIRROR_ROOT）" mirror_newer
! stages_kind "$MODE" android || verdict 'Android APK 与其源码存档（只随 client/full 发布）' apk_source_ok
# shellcheck disable=SC2046 # one shipped revision per word
! in_plan "$MODE" aihub || verdict "已发出的 deploy/sql 目录与本次提交逐字节相同（目录冻结；v* tag 与 releases.tsv 记的发布）" sql_frozen "$REPO" HEAD $(shipped_revs "$REPO" "$STATE_DIR")
! in_plan "$MODE" aihub || verdict "快照的 deploy.sh 有服务器模式（--on-server：aihub 系列的部署包，Mac 应用的「升级…」用它）" aihub_deploy_ready "$REPO/.polyforge/deploy.sh"
if dry; then
  if (( REHEARSAL )); then note '演练：不连 VM、不查线上证书'
  else note "VM（只读，$PUB_USER）：status --json --verify；helper sha = kit、无锁、ledger +a、$DIST_CHANNEL 与镜像目录一致；dl 与主页证书 ≥ 14 天"; fi
  note 'Docker：docker info'
  ! builds_with_qemu "$MODE" || note "docker buildx 可用（构建共享 AIHub 镜像）"
  ! builds_with_qemu "$MODE" || note "arm64 运行探针：docker run --platform linux/arm64 $ARM64_PROBE 的 uname -m 必须是 aarch64（binfmt 重启后会丢：tonistiigi/binfmt --install arm64 重新注册）"
  (( problems == 0 )) || say "    !! 实跑时 preflight 会在上面 ✗ 的项失败（$problems 项）"
  exit 0
fi

if (( REHEARSAL )); then
  say '演练：不连 VM、不查线上证书'
else
  verdict "VM 与 kit、镜像目录一致（只读）" vm_ready
  verdict "dl 与主页证书 ≥ 14 天" tls_days
fi
verdict 'Docker 可用' docker info --format '{{.ServerVersion}}'
! builds_with_qemu "$MODE" || verdict "arm64 容器能运行：$ARM64_PROBE 里 uname -m = aarch64（binfmt 的 qemu-aarch64）" arm64_runs "$ARM64_PROBE"
! builds_with_qemu "$MODE" || verdict 'docker buildx 可用' docker buildx version

say "preflight 通过"
