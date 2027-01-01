# shellcheck shell=bash
# shellcheck disable=SC2034

KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# With the caller's NODE_ENV=production, npm ci leaves out devDependencies.
unset NODE_ENV
# A host container has no LANG, and the kit prints and matches UTF-8. A caller's LC_ALL still wins.
export LC_CTYPE=C.UTF-8
LIB=$KIT/lib
# shellcheck source=entry.sh
. "$LIB/entry.sh"
# shellcheck source=config.sh
. "$LIB/config.sh"
release_config_load || exit 1
SCRATCH=$PF_RELEASE_SCRATCH
CH=$PF_RELEASE_DATA_DIR
KEY=$PF_RELEASE_SIGNING_KEY                      # signing key: only ever on stdin (sign_native, sign_channel, scan_with_key)
PUBKEY=$PF_RELEASE_PUBLIC_KEY
REPO=$(cd -- "$KIT/../.." && pwd -P)
APPS=$REPO/apps
STATE_DIR=${RELEASE_STATE_DIR:-$PF_RELEASE_STATE_DIR}
SESSIONS=${RELEASE_SESSIONS:-$SCRATCH/sessions}
RAW=${RELEASE_RAW:-$SCRATCH/raw}
RUN_LOCK=${RELEASE_RUN_LOCK:-/tmp/pf286-dev-release.lock}
HEAVY_LOCK=${RELEASE_HEAVY_LOCK:-/tmp/pf286-release-heavy.lock}
PLATFORMS=(linux-amd64 linux-arm64 darwin-arm64)
LINUX_CLIENT_PLATFORMS=(linux-amd64)
ARTIFACTS=${RELEASE_ARTIFACTS:-$CH/artifacts}
SKILLS=(polyforge output-format lane-authoring ticket-talk polyforge-feedback project-onboarding agent-authoring skill-authoring automation-authoring)
DEV_KEY_ID=dev-1a312310322d2bf5
DEPS=$CH/deps
export PLAYWRIGHT_BROWSERS_PATH=$DEPS/playwright
LINUX_LIBS_SYSROOT=$DEPS/linux-libs/root
DESKTOP_LIBS=$DEPS/gtk/usr/lib/x86_64-linux-gnu:$LINUX_LIBS_SYSROOT/usr/lib/x86_64-linux-gnu
RCODESIGN=$DEPS/rcodesign/apple-codesign-0.29.0-x86_64-unknown-linux-musl/rcodesign
# mkfs.hfsplus is hfsprogs' and needs the system libcrypto.so.3; apps/desktop/README.md has the build of libdmg-hfsplus.
DMG_TOOLS=$DEPS/dmg-tools/bin
CERTUTIL=$DEPS/trust-tools/usr/bin/certutil
# PRUNE_PATHS by path: a tracked directory may be called release (tools/release, workflows/release).
PRUNE_NAMES=(node_modules out .cache test-results)
PRUNE_PATHS=(apps/desktop/release)
GATE_RECORDS=${RELEASE_GATE_RECORDS:-$CH/gate-records}
GATE_VERIFY_GROUP=G8
# shellcheck source=verify-items.sh
. "$LIB/verify-items.sh"
PAGE_FORBIDDEN=('工作站' '客户端' 'randomUUID')
VM_KIT=$KIT/vm
VM_IP=$PF_RELEASE_VM_HOST
DL_ORIGIN=$PF_RELEASE_DL_ORIGIN
SITE_ORIGIN=$PF_RELEASE_SITE_ORIGIN
PUB_USER=$PF_RELEASE_VM_PUB_USER
PUB_SSH_KEY=${PUB_SSH_KEY:-$PF_RELEASE_VM_PUB_KEY}
MIRROR=${MIRROR:-$PF_RELEASE_MIRROR}
MIRROR_ROOT=$MIRROR/root
PF_CHANNEL=$VM_KIT/files/pf-channel
STAGE_MJS=$VM_KIT/lib/stage.mjs
NATIVE_ENVELOPE=$KIT/native-envelope.mjs
# release, rc and dev share the one key named dev: the clients pin it. test signs with a throwaway key.
PUBLIC_CHANNELS=(release rc dev)
dist_key_name() { if [[ $1 == test ]]; then echo test; else echo dev; fi; }
DIST_CHANNEL=${DIST_CHANNEL:-}
DIST_KEY=${DIST_KEY:-$KEY}
DIST_PUBKEY=${DIST_PUBKEY:-$PUBKEY}
DIST_KEY_NAME=${DIST_KEY_NAME:-$(dist_key_name "$DIST_CHANNEL")}
REHEARSAL=${REHEARSAL:-0}
DIST_MAX_DISK_PCT=${DIST_MAX_DISK_PCT:-85}

say() { printf '%s\n' "$*"; }
utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Every check that can fail a release runs before publish-vm, so a failed one leaves the VM and the mirror untouched.
plan_for() {
  case $1 in
    site) echo stage rehearse publish-vm ;;
    dev-publish) echo stage rehearse publish-vm prune-vm ;;
    host) echo preflight baseline freeze deps verify pf aihub package bundle-check host-smoke knob-audit stage \
               gates rehearse publish-vm prune-vm docker-restore secret-scan handoff ;;
    client) echo preflight baseline freeze deps verify mac linux-client windows-client android-smoke knob-audit stage \
                 gates rehearse publish-vm prune-vm docker-restore secret-scan handoff ;;
    full) echo preflight baseline freeze deps verify pf aihub package bundle-check host-smoke mac linux-client \
               windows-client android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff ;;
    *) return 1 ;;
  esac
}
stage_kinds() {
  case $1 in
    host) echo native-host aihub ;;
    client) echo mac linux-client windows-client android ;;
    full) echo native-host aihub mac linux-client windows-client android ;;
    dev-publish) echo native-host aihub mac linux-client windows-client android ;;
    *) return 1 ;;
  esac
}
stages_kind() { [[ " $(stage_kinds "$1") " == *" $2 "* ]]; }
in_plan() { [[ " $(plan_for "$1") " == *" $2 "* ]]; }
rehearsal_plan() {
  local s out=()
  for s in $(plan_for "$1"); do out+=("$s"); [[ $s != rehearse ]] || break; done
  [[ ${out[*]: -1} == rehearse ]] || return 1
  echo "${out[*]} docker-restore secret-scan"
}
builds_with_qemu() { in_plan "$1" aihub; }
live_native() {
  local root=$1 ch=$2 platform=$3 pointer payload tar
  pointer=$root/dl/channels/$ch/bundle/$platform/manifest.json
  [[ -f $pointer ]] || return 0
  payload=$(jq -r .payload "$pointer" | base64 -d) || { echo "$pointer 读不了" >&2; return 1; }
  tar=$root/dl/channels/$ch/bundle/$platform/$(jq -r .version <<< "$payload")/polyforge-host-$(jq -r .version <<< "$payload")-$platform.tar
  node "$NATIVE_ENVELOPE" verify --tar "$tar" --channel "$ch" --version "$(jq -r .version <<< "$payload")" \
    --platform "${platform/-//}" --min-client "$(jq -r .minClient <<< "$payload")" --public-key "$PUBKEY" --envelope "$pointer" \
    > /dev/null || { echo "$pointer 验签失败或 tar 不符" >&2; return 1; }
  printf '%s\n' "$tar"
}
latest_alias() {
  local rel=$1 file=$2 ch series
  [[ $rel =~ ^dl/channels/(release|rc|dev)/(mac|android|linux-client/linux-amd64|windows-client/windows-amd64)/manifest\.json$ ]] || return 0
  ch=${BASH_REMATCH[1]} series=${BASH_REMATCH[2]}
  [[ $file =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || return 1
  printf '%s/channels/%s/%s/latest %s/channels/%s/%s/%s\n' "$DL_ORIGIN" "$ch" "$series" "$DL_ORIGIN" "$ch" "$series" "$file"
}
step_script() {
  case $1 in
    stage) if [[ ${2:-} == site ]]; then echo 'stage.sh --site-only'; else echo stage.sh; fi ;;
    *) printf '%s.sh\n' "$1" ;;
  esac
}
step_title() {
  [[ ${2:-} != site || $1 != stage ]] || { echo '只发主页：用镜像目录里线上签好的 mac/android 信封 build 主页，与线上逐个比较，只上传变了的 site/ 文件（不签名、不读私钥）'; return 0; }
  case $1 in
    preflight) echo "前置检查：发布 worktree（干净、detached、HEAD = --commit）、工具、密钥权限与 key id、频道镜像目录与 VM、上次发布状态" ;;
    baseline) echo '记录 Docker 基线（容器、卷、网络、镜像、在用容器启动时间）' ;;
    freeze) echo '冻结发布提交：git archive HEAD（整仓）→ W/source，记 W/source-commit.txt，算指纹，git diff --name-status 对比上次发布的提交' ;;
    deps) echo '快照依赖：仓库根 npm ci（workspaces 的唯一锁文件，不跑安装脚本）+ Electron 二进制' ;;
    verify) echo '核心全量各项（typecheck、unit、browser、e2e:workstation、desktop、service、bundle/segfetch/site 测试；门禁记录指纹一致且全 0 则复用）+ build:web' ;;
    pf) echo 'pf 制品：TS pf（快照的 build.mjs，各平台同一份字节）、每个平台的 AIHub（W/source.tar 的 make dev-build：linux-amd64、linux-arm64、darwin-arm64）与 darwin 的 pf-pty，workflows 与技能取自同一提交' ;;
    aihub) echo '共享 AIHub 的频道文件（两个架构）：pf 的 aihub + 快照的 deploy/Dockerfile 经 BuildKit 构建（载入并在同一次构建里导出存档），核对 index.json、镜像 ID、/aihub 的 sha256、--version、HTTP 应答；zstd 存档与部署包（deploy.sh、sql、compose 示例）' ;;
    package) echo 'native-package.mjs：三个平台的原生主机 tar（含 runtime.json 钉住的 Node、两平台都带的 Tailscale 节点——Linux 用 tailscale.json 钉值、darwin 用 tailscale_source_dir 源码构建——与 hostop）+ native-envelope.mjs 签信封（私钥只走 stdin）' ;;
    bundle-check) echo 'Bundle 核对：信封验签、tar 的 .release.json、pf、aihub、runtime、tailscale、workflows、web 与输入逐字节，禁用文案' ;;
    host-smoke) echo 'host-smoke：一次性无 systemd、无 sudo 的 Ubuntu 容器里，root 与普通账户各跑一遍首装 N-1 → 写 AIHub 标记 → 升级 N → 坏候选自动回滚 → 手动回滚（每步 kill -9/断 SSH 续跑）→ 两客户端并发重跑 → 保留数据卸载 → 重装 → 杀 station 自动拉起 → kill -9 看管进程后 start-host 接管（一套服务）→ 两客户端并发 start-host 仍一个看管进程 → 容器重启后 status 全停、start-host 恢复 → 内置 AIHub 数据' ;;
    mac) echo 'Mac 包：package:mac、verify-mac、test:desktop、交付目录' ;;
    linux-client) echo 'Linux 客户端：package:linux（用户目录 tar.gz 与 .desktop），核对归档内容，交付目录' ;;
    windows-client) echo 'Windows 客户端：package:windows（安装程序 .exe，不用 wine），核对包里没有 .node，交付目录' ;;
    stage) echo '分发频道：items.json → 签信封（私钥只走 stdin）→ 用签好的客户端信封 build 主页 → 一次上传（PROMOTE.json + 文件）' ;;
    gates) echo '安全门（上传的字节）：密钥扫描（签名私钥只走 stdin、嵌套压缩包、按 sha256 缓存）、信任链与信封、knob-audit、APK、vm-check（只读）' ;;
    rehearse) echo '分发频道：在镜像目录的一次性副本上用同一个 pf-channel 完整 promote、验签、修剪 dry-run、回退演练' ;;
    publish-vm) echo '分发频道：VM 快照 → rsync 到 incoming → promote → 公网 HTTPS 后检查（含 latest 别名 302，失败即 revert，exit 10）→ 镜像目录同步' ;;
    prune-vm) echo '分发频道：VM 与镜像目录 dry-run 删除清单一致、与独立算出的保留集合不相交，再按清单 sha256 确认修剪' ;;
    android-smoke) echo '安卓冷启动冒烟（有 APK 时）：同一源码重建核对发布 APK，x86_64 构建装进全新 Redroid，冷启动、主机列表、手动填写进主机页、撤销清凭据、logcat 无崩溃（≤10 分钟）' ;;
    knob-audit) echo '测试开关审计：产品源码的开关全部登记（lib/knobs.tsv），Mac 启动参数、发布的 JS 不设也不含，APK 的调试状态与可绕过校验的挂钩' ;;
    docker-restore) echo '清理本次 Docker 资源与 builder，核对容器、卷、网络回到基线' ;;
    secret-scan) echo 'secret-scan：签名私钥、PEM 私钥、GitHub token、密码' ;;
    handoff) echo '生成 BUILD-INFO 与 handoff.md，更新发布状态' ;;
    *) echo '?' ;;
  esac
}

keep_going_step() {
  case $1 in host-smoke|android-smoke) return 0 ;; *) return 1 ;; esac
}
# About 3x the step's longest passing run, and above its quietest legitimate phase (QEMU, docker builds, the VM's
# re-hash).
step_limits() {
  case $1 in
    verify) echo 5400 900 ;;
    gates|host-smoke) echo 3600 300 ;;
    publish-vm) echo 3600 600 ;;
    mac|aihub) echo 2400 900 ;;
    deps|pf|linux-client|windows-client) echo 1800 600 ;;
    android-smoke|secret-scan) echo 1200 600 ;;
    preflight|freeze|package|bundle-check|knob-audit|stage|rehearse|prune-vm|docker-restore) echo 900 300 ;;
    baseline|handoff) echo 300 120 ;;
    *) return 1 ;;
  esac
}

fragments_assembled() {
  local repo=$1 c=$2 conf dir waiting="" key val rest
  git -C "$repo" rev-parse -q --verify "$c^{commit}" > /dev/null || { echo "读不到提交 $c"; return 1; }
  conf=$(git -C "$repo" show "$c:.polyforge/fragments.conf" 2> /dev/null) || return 0
  while IFS='=' read -r key val; do
    [[ $key == doc ]] || continue
    read -r _ dir rest <<< "$val"
    [[ -n $dir && -z $rest ]] || { echo ".polyforge/fragments.conf：doc= 行要写 <文件> <片段目录>：$val"; return 1; }
    waiting+=$(git -C "$repo" ls-tree -r --name-only "$c" -- "$dir/")
  done <<< "$conf"
  [[ -z $waiting ]] && return 0
  echo "还有没拼接的片段（$(tr '\n' ' ' <<< "$waiting")）：先跑 GOWORK=off go run ./tools/fragments assemble，提交合入后再冻结"
  return 1
}
version_valid() { node "$LIB/release-version.mjs" core "$1" > /dev/null 2>&1; }
version_in_line() { [[ $(node "$LIB/release-version.mjs" core "$1" 2> /dev/null) == "$LINE" ]]; }
version_tag() {
  local t=$1
  if [[ $t == *-* ]]; then t=${t#*-}; else t=v$t; fi
  sed -E ':a; s/([0-9])\.([0-9])/\1-\2/; ta; s/\.//g' <<< "$t"
}
rehearsal_version() {
  local next
  [[ $1 == *-* || $1 == *.dev.* ]] || return 1
  next=${1%.*}.$(( ${1##*.} + 1 ))
  version_in_line "$next" && printf '%s\n' "$next"
}
version_cmp() { node "$LIB/release-version.mjs" cmp "$1" "$2" 2> /dev/null; }

dev_channel_versions() {
  local root=$1
  {
    [[ ! -f $root/ledger.tsv ]] || awk -F '\t' '!/^#/ { print $4 }' "$root/ledger.tsv"
    if [[ -f $root/dl/channels/dev/index.json ]]; then
      jq -r .payload "$root/dl/channels/dev/index.json" 2> /dev/null | base64 -d 2> /dev/null | jq -r .version 2> /dev/null || true
    fi
    [[ ! -d $root/dl/channels/dev ]] || find "$root/dl/channels/dev" -type f -name 'manifest-*.json' -printf '%f\n' 2> /dev/null |
      sed -n 's/^manifest-\(.*\)\.json$/\1/p'
    [[ ! -d $root/dl/channels/dev ]] || find "$root/dl/channels/dev" -type d -printf '%f\n' 2> /dev/null
  } | sort -u
}
dev_version_newer() {
  local root=$1 v=$2 x kind
  [[ $(node "$LIB/release-version.mjs" kind "$v" 2> /dev/null) == dev ]] || return 1
  while IFS= read -r x; do
    [[ -n $x ]] || continue
    kind=$(node "$LIB/release-version.mjs" kind "$x" 2> /dev/null) || continue
    [[ $kind == dev ]] || continue
    [[ $(version_cmp "$v" "$x") == 1 ]] || return 1
  done < <(dev_channel_versions "$root")
}
dev_input_version() {
  local dir=$1 f name v found=''
  [[ -d $dir ]] || return 1
  for f in "$dir"/*; do
    [[ -f $f && ! -L $f ]] || continue
    name=${f##*/}
    case $name in
      polyforge-host-*-linux-amd64.tar) v=${name#polyforge-host-}; v=${v%-linux-amd64.tar} ;;
      polyforge-host-*-linux-arm64.tar) v=${name#polyforge-host-}; v=${v%-linux-arm64.tar} ;;
      polyforge-host-*-darwin-arm64.tar) v=${name#polyforge-host-}; v=${v%-darwin-arm64.tar} ;;
      Polyforge-*-arm64.dmg) v=${name#Polyforge-}; v=${v%-arm64.dmg} ;;
      Polyforge-*-linux-amd64.tar.gz) v=${name#Polyforge-}; v=${v%-linux-amd64.tar.gz} ;;
      Polyforge-*-windows-amd64.exe) v=${name#Polyforge-}; v=${v%-windows-amd64.exe} ;;
      polyforge-android-*-arm64.apk) v=${name#polyforge-android-}; v=${v%-arm64.apk} ;;
      polyforge-android-*-src.tar.gz) v=${name#polyforge-android-}; v=${v%-src.tar.gz} ;;
      polyforge-aihub-deploy-*.tar.gz) v=${name#polyforge-aihub-deploy-}; v=${v%.tar.gz} ;;
      polyforge-aihub-*-arm64.tar.zst) v=${name#polyforge-aihub-}; v=${v%-arm64.tar.zst} ;;
      polyforge-aihub-*-amd64.tar.zst) v=${name#polyforge-aihub-}; v=${v%-amd64.tar.zst} ;;
      polyforge-aihub-*-arm64.json) v=${name#polyforge-aihub-}; v=${v%-arm64.json} ;;
      polyforge-aihub-*-amd64.json) v=${name#polyforge-aihub-}; v=${v%-amd64.json} ;;
      *) continue ;;
    esac
    [[ -n $v ]] || continue
    if [[ -z $found ]]; then found=$v; elif [[ $found != "$v" ]]; then return 1; fi
  done
  [[ -n $found ]] || return 1
  printf '%s\n' "$found"
}
dev_input_files() {
  local v=$1 p
  for p in linux-amd64 linux-arm64 darwin-arm64; do printf 'polyforge-host-%s-%s.tar\n' "$v" "$p"; done
  printf 'Polyforge-%s-arm64.dmg\nPolyforge-%s-linux-amd64.tar.gz\nPolyforge-%s-windows-amd64.exe\n' "$v" "$v" "$v"
  dev_android_apk "$v"
}
dev_android_apk() { printf 'polyforge-android-%s-arm64.apk\n' "$1"; }
dev_android_snapshot() { printf 'polyforge-android-%s-src.tar.gz\n' "$1"; }
dev_aihub_files() {
  local v=$1 a
  printf 'polyforge-aihub-deploy-%s.tar.gz\n' "$v"
  for a in "${ARCHES[@]}"; do
    printf 'polyforge-aihub-%s-%s.tar.zst\npolyforge-aihub-%s-%s.json\n' "$v" "$a" "$v" "$a"
  done
}
dev_aihub_present() {
  local f
  for f in $(dev_aihub_files "$2"); do [[ -e $1/$f ]] && return 0; done
  return 1
}
dev_input_sidecar() {
  local dir=$1 f=$2 sidecar line digest
  sidecar=$dir/$f.content-digest
  [[ -f $sidecar && ! -L $sidecar ]] || { echo "缺少 $f.content-digest（$dir）" >&2; return 1; }
  [[ $(grep -c . "$sidecar") == 1 ]] || { echo "$f.content-digest 必须恰好一行" >&2; return 1; }
  line=$(head -n 1 "$sidecar")
  digest=${line%%  *}
  [[ $line == "$digest  $f" && $digest =~ ^[0-9a-f]{64}$ ]] || { echo "$f.content-digest 格式不对（要 <64 位小写 hex>  $f）" >&2; return 1; }
  printf '%s\n' "$digest"
}
dev_content_digest() {
  local f=$1 name=${1##*/}
  case $name in
    polyforge-host-*.tar) node "$LIB/content-digest.mjs" native-host "$f" ;;
    Polyforge-*.dmg) node "$LIB/content-digest.mjs" mac-app "$f" --dmg-tools "${PF_DMG_TOOLS:-$DMG_TOOLS}" ;;
    Polyforge-*.tar.gz) node "$LIB/content-digest.mjs" linux-client "$f" ;;
    Polyforge-*.exe) node "$LIB/content-digest.mjs" windows-client "$f" ;;
    # in a subshell: the AIHub's digest is of a build with the caller's Go
    polyforge-android-*.apk) (android_env_source; node "$LIB/content-digest.mjs" android "$f" "${f%-arm64.apk}-src.tar.gz") ;;
    polyforge-aihub-deploy-*.tar.gz|polyforge-aihub-*-arm64.tar.zst|polyforge-aihub-*-amd64.tar.zst|polyforge-aihub-*-arm64.json|polyforge-aihub-*-amd64.json)
      node "$LIB/content-digest.mjs" aihub "$f" --source "$REPO" ;;
    *) echo "未知的 dev-publish 输入类型：$f" >&2; return 1 ;;
  esac
}
dev_file_sidecars() {
  local dir=$1 f=$2 sha line want
  [[ -f $dir/$f && ! -L $dir/$f ]] || { echo "缺少 $f（$dir）" >&2; return 1; }
  [[ -f $dir/$f.sha256 && ! -L $dir/$f.sha256 ]] || { echo "缺少 $f.sha256（$dir）" >&2; return 1; }
  sha=$(sha256sum "$dir/$f" | cut -d ' ' -f1)
  line=$(head -n 1 "$dir/$f.sha256")
  [[ $line == "$sha  $f" ]] || { echo "$f.sha256 与文件不符" >&2; return 1; }
  [[ $(grep -c . "$dir/$f.sha256") == 1 ]] || { echo "$f.sha256 必须恰好一行" >&2; return 1; }
  want=$(dev_input_sidecar "$dir" "$f") || return 1
  printf '%s\n' "$want"
}
dev_input_check() {
  local dir=$1 v=$2 f want got snap aihub_digest=''
  snap=$(dev_android_snapshot "$v")
  [[ -f $dir/$snap && ! -L $dir/$snap ]] || { echo "缺少 $snap（$dir）" >&2; return 1; }
  for f in $(dev_input_files "$v"); do
    want=$(dev_file_sidecars "$dir" "$f") || return 1
    got=$(dev_content_digest "$dir/$f") || { echo "$f 算不出内容摘要" >&2; return 1; }
    [[ $got == "$want" ]] || { echo "$f 的 .content-digest 侧车过期：与重算的内容摘要不符" >&2; return 1; }
  done
  if dev_aihub_present "$dir" "$v"; then
    for f in $(dev_aihub_files "$v"); do
      want=$(dev_file_sidecars "$dir" "$f") || return 1
      [[ -n $aihub_digest ]] || aihub_digest=$(dev_content_digest "$dir/polyforge-aihub-deploy-$v.tar.gz") || { echo "AIHub 算不出内容摘要" >&2; return 1; }
      [[ $want == "$aihub_digest" ]] || { echo "$f 的 .content-digest 侧车过期：与重算的内容摘要不符" >&2; return 1; }
    done
  fi
}
dev_live_content_digest() {
  local root=$1 series=$2 pointer payload digest
  pointer=$root/dl/channels/dev/$series/manifest.json
  [[ -e $pointer ]] || return 0
  payload=$(jq -er .payload "$pointer" 2> /dev/null) || { echo "$pointer 读不了" >&2; return 1; }
  payload=$(base64 -d <<< "$payload" 2> /dev/null) || { echo "$pointer 的 payload 不是 base64" >&2; return 1; }
  digest=$(jq -r '.contentDigest // empty' <<< "$payload" 2> /dev/null) || { echo "$pointer 的 payload 不是 JSON" >&2; return 1; }
  [[ -z $digest || $digest =~ ^[0-9a-f]{64}$ ]] || { echo "$pointer 的 contentDigest 格式不对" >&2; return 1; }
  [[ -z $digest ]] || printf '%s\n' "$digest"
}
dev_selected_series() {
  local dir=$1 v=$2 root=$3 f digest old picked=''
  for f in "${PLATFORMS[@]}"; do
    digest=$(dev_input_sidecar "$dir" "polyforge-host-$v-$f.tar") || return 1
    old=$(dev_live_content_digest "$root" "bundle/$f") || return 1
    [[ -n $old && $old == "$digest" ]] || picked='native-host'
  done
  f=Polyforge-$v-arm64.dmg
  digest=$(dev_input_sidecar "$dir" "$f") || return 1
  old=$(dev_live_content_digest "$root" mac) || return 1
  [[ -n $old && $old == "$digest" ]] || picked+=' mac'
  f=Polyforge-$v-linux-amd64.tar.gz
  digest=$(dev_input_sidecar "$dir" "$f") || return 1
  old=$(dev_live_content_digest "$root" linux-client/linux-amd64) || return 1
  [[ -n $old && $old == "$digest" ]] || picked+=' linux-client'
  f=Polyforge-$v-windows-amd64.exe
  digest=$(dev_input_sidecar "$dir" "$f") || return 1
  old=$(dev_live_content_digest "$root" windows-client/windows-amd64) || return 1
  [[ -n $old && $old == "$digest" ]] || picked+=' windows-client'
  f=$(dev_android_apk "$v")
  digest=$(dev_input_sidecar "$dir" "$f") || return 1
  old=$(dev_live_content_digest "$root" android) || return 1
  [[ -n $old && $old == "$digest" ]] || picked+=' android'
  if dev_aihub_present "$dir" "$v"; then
    digest=$(dev_input_sidecar "$dir" "polyforge-aihub-deploy-$v.tar.gz") || return 1
    for f in "${ARCHES[@]}"; do
      old=$(dev_live_content_digest "$root" "aihub/$f") || return 1
      [[ -n $old && $old == "$digest" ]] || { picked+=' aihub'; break; }
    done
  fi
  printf '%s\n' "${picked# }"
}
dev_ship_series() {
  local changed s held_text=无
  local -a ship=() held=()
  changed=$(dev_selected_series "$1" "$2" "$3") || die "dev-publish：读不了输入侧车或线上摘要（$1）"
  for s in $changed; do
    if [[ $s == native-host || $s == aihub || ,$4, == *",$s,"* ]]; then ship+=("$s"); else held+=("$s"); fi
  done
  (( ! ${#held[@]} )) || held_text="${held[*]}（要带上就加 --apps ${4:+$4,}$(IFS=,; echo "${held[*]}")）"
  (( ${#ship[@]} )) || die "dev-publish：内容没有变化（主机、共享 AIHub 和点名的应用均与线上一致），拒绝发布。有变化、这次不发：$held_text"
  printf '%s\n' "${ship[*]}" "$held_text"
}
release_tag_check() {
  local repo=$1 commit=$2 tag=$3 got
  if git -C "$repo" rev-parse -q --verify "refs/tags/$tag" > /dev/null; then
    got=$(git -C "$repo" rev-parse -q --verify "refs/tags/$tag^{commit}") || { echo "标签 $tag 不指向提交" >&2; return 1; }
    [[ $got == "$commit" ]] || { echo "标签 $tag 已存在并指向 $got，不是 $commit" >&2; return 1; }
  fi
}
release_tag() {
  local repo=$1 commit=$2 tag=$3
  git -C "$repo" rev-parse -q --verify "$commit^{commit}" > /dev/null || { echo "读不到提交 $commit" >&2; return 1; }
  release_tag_check "$repo" "$commit" "$tag" || return 1
  git -C "$repo" rev-parse -q --verify "refs/tags/$tag" > /dev/null && return 0
  git -C "$repo" tag -a "$tag" -m "Polyforge $tag" "$commit"
}
publishes_aihub() {
  jq -e '(.pointers // {} | keys) | any(test("^dl/channels/(dev|rc|release)/aihub/(arm64|amd64)/manifest\\.json$"))' "$1" > /dev/null
}
dev_mac_min_macos() {
  node "$LIB/dev-mac-minos.mjs" --dmg "$1" --tools "${PF_DMG_TOOLS:-$DMG_TOOLS}"
}

render_upgrade() {
  local out
  out=$(sed -e "s/{{PREV}}/$2/g" -e "s/{{NEXT}}/$3/g" -e "s/{{ZIP}}/$4/g" "$1") || return 1
  [[ $out != *'{{'* ]] || { echo "$1 还有未替换的占位符" >&2; return 1; }
  printf '%s\n' "$out"
}

steps_record() { printf '%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" >> "$1"; }
steps_last_rc() {
  [[ -f $1 ]] || return 0
  awk -F '\t' -v s="$2" '$1 == s { rc = $2 } END { if (rc != "") print rc }' "$1"
}
resume_check() {
  local file=$1 target=$2 s rc
  shift 2
  for s in "$@"; do
    [[ $s == "$target" ]] && return 0
    rc=$(steps_last_rc "$file" "$s")
    [[ $rc == 0 ]] || { echo "步骤 $s 未成功（rc=${rc:-未运行}），不能从 $target 续跑；请从 $s 续跑" >&2; return 1; }
  done
  echo "步骤 $target 不在本模式的计划里：$*" >&2
  return 1
}
find_run() {
  local d last=
  for d in "$1"/*-286-"$2"-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]; do
    [[ -f $d/release.env ]] && last=$d
  done
  [[ -n $last ]] && printf '%s\n' "$last"
}
new_run_name() { printf '%s-286-%s-%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$1" "$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"; }

env_write() {
  local file=$1 name
  shift
  : > "$file"
  for name in "$@"; do printf '%s=%q\n' "$name" "${!name-}" >> "$file"; done
}
env_load() {
  local line
  [[ -f $1 ]] || return 1
  while IFS= read -r line; do
    [[ $line =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || continue
    eval "${line%%=*}=${line#*=}"
  done < "$1"
}

link_into() {
  ln "$1" "$2" 2> /dev/null && return 0
  cp --preserve=mode,timestamps "$1" "$2" && cmp -s "$1" "$2"
}
can_hardlink() {
  # Not st_dev: two mounts of one filesystem (a bind mount) share it, and link() between them still fails with EXDEV.
  local f probe=$2/.can-hardlink-probe.$$
  f=$(find "$1" -type f -print -quit) && [[ -n $f ]] || return 1
  ln "$f" "$probe" 2> /dev/null || return 1
  rm -f "$probe"
}
run_from() {
  local in=$1 log=$2
  shift 2
  if dry; then printf '    $ %s < %s > %s 2>&1\n' "$(shq "$@")" "$in" "$log"; else "$@" < "$in" > "$log" 2>&1; fi
}
check() {
  local what=$1
  shift
  if dry; then printf '    ? %s\n' "$what"; elif ! "$@"; then die "检查失败：$what"; fi
}

now_ms() { local t=${EPOCHREALTIME//[.,]/}; printf '%s\n' "$(( t / 1000 ))"; }
session_procs() {
  local p stat rest
  local -a fields
  for p in /proc/[0-9]*; do
    { read -r stat < "$p/stat"; } 2> /dev/null || continue
    rest=${stat##*) }
    read -r -a fields <<< "$rest"
    [[ ${fields[3]} == "$1" ]] || continue
    stat=${stat#*(}
    printf '%s %s %s\n' "${p#/proc/}" "${fields[1]}" "${stat%)*}"
  done
}
watch_signature() {
  local sid=$1 pid ppid comm io total=0 waiting=0 key value
  local -A parent=() flock=()
  while read -r pid ppid comm; do
    parent[$ppid]=1
    [[ $comm == flock ]] && flock[$pid]=1
    while read -r key value; do
      [[ $key == rchar: || $key == wchar: ]] && total=$(( total + value ))
    done 2> /dev/null < "/proc/$pid/io"
  done < <(session_procs "$sid")
  for pid in "${!flock[@]}"; do [[ -n ${parent[$pid]:-} ]] || waiting=1; done
  printf '%s|%s|%s %s\n' "$(stat -c %s "$2" 2> /dev/null)" "$(stat -c %.9Y "$3" 2> /dev/null)" "$total" "$waiting"
}
run_watched() {
  local log=$1 timeout=$2 stall=$3 pid t0 tprev tnow tlast wait_ms=0 sig prev='' waiting reason='' rc i
  local -a procs
  local tick=${RELEASE_WATCH_TICK:-5} grace=${RELEASE_WATCH_GRACE:-10}
  shift 3
  rm -f "$log.watchdog" "$log.progress"
  RELEASE_PROGRESS_FILE=$log.progress setsid "$@" >> "$log" 2>&1 < /dev/null &
  pid=$!
  t0=$(now_ms) tprev=$t0 tlast=$t0
  local tick_ms poll
  tick_ms=$(awk -v t="$tick" 'BEGIN { printf "%d", t * 1000 }') poll=$(awk -v t="$tick" 'BEGIN { print (t < 0.2 ? t : 0.2) }')
  while kill -0 "$pid" 2> /dev/null; do
    while kill -0 "$pid" 2> /dev/null && (( $(now_ms) - tprev < tick_ms )); do sleep "$poll"; done
    kill -0 "$pid" 2> /dev/null || break
    tnow=$(now_ms)
    read -r sig waiting <<< "$(watch_signature "$pid" "$log" "$log.progress")"
    if (( waiting )); then
      wait_ms=$(( wait_ms + tnow - tprev )) tlast=$tnow
    elif [[ $sig != "$prev" ]]; then
      prev=$sig tlast=$tnow
    fi
    tprev=$tnow
    if (( tnow - t0 - wait_ms > timeout * 1000 )); then reason="超时：工作超过 ${timeout} 秒（不含等锁 $(( wait_ms / 1000 )) 秒）"; break; fi
    if (( tnow - tlast > stall * 1000 )); then reason="停滞：${stall} 秒没有进展（日志不长、进度标记不变、进程不读不写）"; break; fi
  done
  if [[ -z $reason ]]; then
    wait "$pid"
    rc=$?
    (( wait_ms < 1000 )) || printf '看门狗：本步等锁共 %s 秒（不计入超时）\n' "$(( wait_ms / 1000 ))" >> "$log"
    return "$rc"
  fi
  {
    printf '\n看门狗：%s；停止整个会话（SIGTERM，%s 秒后 SIGKILL）。当时的进程：\n' "$reason" "$grace"
    ps -o pid=,ppid=,etime=,args= -s "$pid" 2> /dev/null | cut -c1-300
  } >> "$log"
  printf '%s\n' "$reason" > "$log.watchdog"
  mapfile -t procs < <(session_procs "$pid" | cut -d ' ' -f1)
  (( ${#procs[@]} == 0 )) || kill -TERM "${procs[@]}" 2> /dev/null
  for (( i = 0; i < grace * 10; i++ )); do
    [[ -n $(session_procs "$pid") ]] || break
    sleep 0.1
  done
  mapfile -t procs < <(session_procs "$pid" | cut -d ' ' -f1)
  (( ${#procs[@]} == 0 )) || kill -KILL "${procs[@]}" 2> /dev/null
  wait "$pid" 2> /dev/null
  if [[ $reason == 超时* ]]; then return 124; else return 125; fi
}

# The signing key goes on stdin only; xtrace is refused, as a shell trace would show the call.
sign_native() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝签名'
  if dry; then printf '    $ node %s < %s >> %s 2>&1\n' "$(shq "$NATIVE_ENVELOPE" "$@")" "$DIST_KEY" "$log"; return 0; fi
  node "$NATIVE_ENVELOPE" "$@" < "$DIST_KEY" >> "$log" 2>&1
}

scan_with_key() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝读私钥'
  if dry; then printf '    $ python3 -I %s < %s >> %s 2>&1\n' "$(shq "$LIB/gates/secret-scan.py" "$@")" "$DIST_KEY" "$log"; return 0; fi
  python3 -I "$LIB/gates/secret-scan.py" "$@" < "$DIST_KEY" >> "$log" 2>&1
}
android_build_tools() {
  if [[ -n ${ANDROID_BUILD_TOOLS:-} ]]; then printf '%s\n' "$ANDROID_BUILD_TOOLS"; return 0; fi
  find "$HOME/Android/Sdk/build-tools" -mindepth 1 -maxdepth 1 -type d 2> /dev/null | sort -V | tail -n 1
}

sign_channel() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝签名'
  if dry; then printf '    $ node %s < %s >> %s 2>&1\n' "$(shq "$STAGE_MJS" "$@")" "$DIST_KEY" "$log"; return 0; fi
  node "$STAGE_MJS" "$@" < "$DIST_KEY" >> "$log" 2>&1
}
dist_check() {
  local channel=$1 name=$2 pub=$3
  case $channel in
    release|rc|dev) [[ $name == dev ]] || { echo "频道 $channel 的密钥名必须是 dev（得到 '$name'）" >&2; return 1; } ;;
    test) [[ $name == test ]] || { echo "test 频道的密钥名必须是 test" >&2; return 1; }
          [[ -f $pub ]] || { [[ $REHEARSAL == 1 ]] && dry && return 0; echo "没有公钥 $pub" >&2; return 1; }
          if cmp -s "$pub" "$PUBKEY"; then echo 'test 频道不得使用正式签名密钥' >&2; return 1; fi ;;
    *) echo "未知频道：'$channel'（release、rc、dev、test）" >&2; return 1 ;;
  esac
}
dist_key_id() {
  if [[ $DIST_KEY_NAME == test ]]; then dryval 'test-<一次性公钥的 key id>' key_id "$DIST_PUBKEY" test
  else printf '%s\n' "$DEV_KEY_ID"; fi
}
need_channel_context() {
  local name
  for name in W L VERSION DIST_CHANNEL DIST_KEY DIST_PUBKEY DIST_KEY_NAME; do
    [[ -n ${!name:-} ]] || die "缺少频道上下文 $name"
  done
  dist_check "$DIST_CHANNEL" "$DIST_KEY_NAME" "$DIST_PUBKEY" || die '频道与密钥不匹配'
  DIST_KEY_ID=$(dist_key_id)
  CW=$W/channel
  P=$W/source/apps
}
channel_run_name() {
  local v=${2//[.+]/-}
  printf '%s-%s-%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$1" "${v,,}"
}
pub_ssh() {
  ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i "$PUB_SSH_KEY" \
    "$PUB_USER@$VM_IP" "$*"
}
# --partial, not --partial-dir: that is created next to the run and stays behind; promote checks every sha256, so a kept
# partial file is harmless.
pub_rsync() {
  rsync -a --partial \
    -e "ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i $PUB_SSH_KEY" \
    "$1/" "$PUB_USER@$VM_IP:$2/"
}
pfc_at() {
  local root=$1
  shift
  PF_CHANNEL_ROOT=$root python3 -I "$PF_CHANNEL" "$@"
}
channel_view() {
  jq -S --arg c "$2" '.channels[$c] // {pointers:{},files:{}} | {pointers: (.pointers | map_values(.sha256)),
    files: (.files | map_values({sha256, size})), unknown: (.unknown // [])}' "$1"
}
channel_view_resume() {
  jq -S --arg c "$2" --slurpfile p "$3" '.channels[$c] // {pointers:{},files:{}} | {pointers: (.pointers | map_values(.sha256)),
    files: (.files | map_values({sha256, size}) | with_entries(select(.key as $k | ($p[0].files[$k].sha256 // null) != .value.sha256))),
    unknown: (.unknown // [])}' "$1"
}
live_index_version() {
  local f=$1/dl/channels/$2/index.json
  [[ -f $f ]] || { echo "没有 $f（频道还没上线）" >&2; return 1; }
  jq -er .payload "$f" | base64 -d | jq -er .version
}
site_only_guard() {
  local cw=$1 re='^site/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}(/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}){0,7}$' bad
  [[ -f $cw/plan.json && -f $cw/upload/PROMOTE.json ]] || { echo "只发主页：$cw 里没有 plan.json 或 upload/PROMOTE.json" >&2; return 1; }
  jq -e '.siteOnly == true and .noop == false' "$cw/plan.json" > /dev/null || { echo '只发主页：plan.json 不是只发主页的 stage' >&2; return 1; }
  bad=$(jq -r --arg re "$re" '(.files // {} | keys[]), (.pointers // {} | keys[] | select(test($re) | not))' "$cw/plan.json") ||
    { echo '只发主页：plan.json 读不了' >&2; return 1; }
  [[ -z $bad ]] || { echo "只发主页：plan.json 里有非主页条目：$bad" >&2; return 1; }
  bad=$(jq -r --arg re "$re" '(.items[].path, (.remove // [])[]) | select(test($re) | not)' "$cw/upload/PROMOTE.json") ||
    { echo '只发主页：PROMOTE.json 读不了' >&2; return 1; }
  [[ -z $bad ]] || { echo "只发主页：PROMOTE.json 里有非主页条目：$bad" >&2; return 1; }
  [[ $(jq -cS '[.items[].path] | sort' "$cw/upload/PROMOTE.json") == "$(jq -cS '.pointers | keys | sort' "$cw/plan.json")" ]] ||
    { echo '只发主页：PROMOTE.json 与 plan.json 的路径不同' >&2; return 1; }
  [[ $(jq -cS '.remove // [] | sort' "$cw/upload/PROMOTE.json") == "$(jq -cS '.site.remove // [] | map("site/" + .) | sort' "$cw/plan.json")" ]] ||
    { echo '只发主页：PROMOTE.json 的 remove 与 plan.json 的 site.remove 不同' >&2; return 1; }
  bad=$(cd "$cw/upload" && find . -mindepth 1 ! -path ./PROMOTE.json ! -path ./files ! -path ./files/site ! -path './files/site/*')
  [[ -z $bad ]] || { echo "只发主页：upload/ 里有主页以外的东西：$bad" >&2; return 1; }
  [[ ! -e $cw/upload/files/site ]] || bad=$(cd "$cw/upload" && find files/site -mindepth 1 ! -type f ! -type d)
  [[ -z $bad ]] || { echo "只发主页：upload/ 里有非普通文件：$bad" >&2; return 1; }
}
# An older pf-channel refuses the series this kit stages, so the first release after a kit change reinstalls the
# helpers.
vm_helpers_current() {
  local h vm kit bad=''
  for h in pf-channel pf-channel-ssh pf-vm-selfcheck; do
    vm=$(jq -r --arg h "$h" '.helpers[$h] // "无"' "$1" 2> /dev/null) kit=$(sha256sum "$VM_KIT/files/$h" | cut -d ' ' -f1)
    [[ $vm == "$kit" ]] || bad+="${bad:+、}$h（VM ${vm:0:12}，kit ${kit:0:12}）"
  done
  [[ -z $bad ]] || { echo "VM 上的 $bad 与 kit 不同：先用 vm/provision.sh 重装 VM 上的 pf-channel、pf-channel-ssh 与 pf-vm-selfcheck（只装 kit 的字节，不动频道内容；旧的 pf-channel 拒收 kit 新发的系列），再重跑这一步" >&2; return 1; }
}
# The upload lands in incoming/ and promote links it into place; the margin keeps the ledger and Caddy's logs writable.
vm_room() {
  local free size need
  free=$(jq -er '.disk_free_bytes | select(type == "number" and . >= 0)' "$1" 2> /dev/null) ||
    { echo "VM 的 status 没有可用的 disk_free_bytes（没有这个字段：VM 上的 pf-channel 比 kit 旧，先跑 vm/provision.sh；-1：VM 读不了磁盘）" >&2; return 1; }
  size=$(find "$2" -type f -printf '%s\n' | awk '{ s += $1 } END { printf "%d\n", s }')
  need=$((2 * size + 1024 * 1024 * 1024))
  (( free >= need )) ||
    { echo "VM 剩余 $free B，本次上传 $size B，需要 ≥ 2×上传量＋1 GiB = $need B：先 prune-vm 修剪或扩容 VM 磁盘" >&2; return 1; }
}
status_problems() {
  jq -r --arg c "$2" '.channels[$c] // {files:{}} | ((.files | to_entries[] | select(.value.mismatch or .value.unledgered)
    | .key), (.unknown // [])[])' "$1"
}

runtime_dir() {
  local platform=$1 pins=$P/station/bundle/runtime.json os arch pin version sha node_arch dir tarball name ext=xz
  os=${platform%-*} arch=${platform#*-} pin=$arch
  [[ $os == linux ]] || pin=$platform ext=gz
  version=$(jq -r .version "$pins") sha=$(jq -r --arg a "$pin" '.sha256[$a]' "$pins")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha =~ ^[0-9a-f]{64}$ ]] || { echo "runtime.json 没有 $pin 的 Node 钉值" >&2; return 1; }
  node_arch=$(case $arch in amd64) echo x64 ;; *) echo "$arch" ;; esac)
  name=node-v$version-$os-$node_arch
  dir=$ARTIFACTS/node/$version/$platform
  if [[ ! -x $dir/bin/node || ! -s $dir/LICENSE ]]; then
    tarball=$ARTIFACTS/node/$version/$name.tar.$ext
    mkdir -p "$ARTIFACTS/node/$version" || return 1
    if [[ $(sha256sum "$tarball" 2> /dev/null | cut -d ' ' -f1) != "$sha" ]]; then
      curl -fsSL -o "$tarball.part" "https://nodejs.org/dist/v$version/$name.tar.$ext" || return 1
      [[ $(sha256sum "$tarball.part" | cut -d ' ' -f1) == "$sha" ]] || { echo "Node $version $platform 的 sha256 不是钉值" >&2; rm -f "$tarball.part"; return 1; }
      mv -f "$tarball.part" "$tarball" || return 1
    fi
    rm -rf "$dir.part" && mkdir -p "$dir.part/bin" || return 1
    tar -xaf "$tarball" -C "$dir.part" --strip-components=1 --no-same-owner "$name/bin/node" "$name/LICENSE" || return 1
    chmod 0755 "$dir.part/bin/node" && chmod 0644 "$dir.part/LICENSE" && rm -rf "$dir" && mv "$dir.part" "$dir" || return 1
  fi
  printf '%s\n' "$dir"
}
tailscale_dir() {
  local platform=$1 pins=$P/station/bundle/tailscale.json arch version sha lic_sha dir tarball license name
  arch=${platform#*-}
  [[ $platform == linux-* ]] || { echo "tailscale_dir 只准备 linux 的 Tailscale（得到 $platform）" >&2; return 1; }
  version=$(jq -r .version "$pins") sha=$(jq -r --arg a "$arch" '.sha256[$a]' "$pins") lic_sha=$(jq -r .sha256.license "$pins")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $sha =~ ^[0-9a-f]{64}$ && $lic_sha =~ ^[0-9a-f]{64}$ ]] ||
    { echo "tailscale.json 没有 $arch 或 LICENSE 的钉值" >&2; return 1; }
  name=tailscale_${version}_${arch}
  dir=$ARTIFACTS/tailscale/$version/$arch license=$ARTIFACTS/tailscale/$version/LICENSE
  tarball=$ARTIFACTS/tailscale/$version/$name.tgz
  if [[ ! -x $dir/tailscaled || ! -s $dir/LICENSE ]]; then
    mkdir -p "$ARTIFACTS/tailscale/$version" || return 1
    if [[ $(sha256sum "$tarball" 2> /dev/null | cut -d ' ' -f1) != "$sha" ]]; then
      curl -fsSL -o "$tarball.part" "https://pkgs.tailscale.com/stable/$name.tgz" || return 1
      [[ $(sha256sum "$tarball.part" | cut -d ' ' -f1) == "$sha" ]] || { echo "Tailscale $version $arch 的 sha256 不是钉值" >&2; rm -f "$tarball.part"; return 1; }
      mv -f "$tarball.part" "$tarball" || return 1
    fi
    if [[ $(sha256sum "$license" 2> /dev/null | cut -d ' ' -f1) != "$lic_sha" ]]; then
      curl -fsSL -o "$license.part" "https://raw.githubusercontent.com/tailscale/tailscale/v$version/LICENSE" || return 1
      [[ $(sha256sum "$license.part" | cut -d ' ' -f1) == "$lic_sha" ]] || { echo "Tailscale $version 的 LICENSE 的 sha256 不是钉值" >&2; rm -f "$license.part"; return 1; }
      mv -f "$license.part" "$license" || return 1
    fi
    rm -rf "$dir.part" && mkdir -p "$dir.part" || return 1
    tar -xaf "$tarball" -C "$dir.part" --strip-components=1 --no-same-owner "$name/tailscale" "$name/tailscaled" || return 1
    cp -- "$license" "$dir.part/LICENSE" && chmod 0755 "$dir.part/tailscale" "$dir.part/tailscaled" && chmod 0644 "$dir.part/LICENSE" \
      && rm -rf "$dir" && mv "$dir.part" "$dir" || return 1
  fi
  printf '%s\n' "$dir"
}
# shellcheck source=aihub-build.sh
. "$LIB/aihub-build.sh"
# shellcheck source=tailscale-build.sh
. "$LIB/tailscale-build.sh"
# tsbridge's go.mod must stay on the version station/bundle/tailscale.json pins.
tailscale_source_dir() {
  local platform=$1 pins=$P/station/bundle/tailscale.json version dir
  [[ $platform == darwin-arm64 ]] || { echo "tailscale_source_dir 只从源码构建 darwin 的 Tailscale（得到 $platform）" >&2; return 1; }
  version=$(jq -r .version "$pins")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "tailscale.json 的版本形状不对：$version" >&2; return 1; }
  dir=$ARTIFACTS/tailscale/$version/darwin-arm64
  if [[ ! -x $dir/tailscaled || ! -x $dir/tailscale || ! -s $dir/LICENSE ]]; then
    mkdir -p "$(dirname -- "$dir")" || return 1
    tailscale_build "$version" "$dir.part" || { rm -rf -- "$dir.part"; return 1; }
    chmod 0755 "$dir.part/tailscale" "$dir.part/tailscaled" && chmod 0644 "$dir.part/LICENSE" \
      && rm -rf -- "$dir" && mv "$dir.part" "$dir" || return 1
  fi
  printf '%s\n' "$dir"
}
android_item() {
  local dir=$ARTIFACTS/android/$1 rec file
  rec=$dir/android.json
  [[ -e $rec ]] || return 0
  file=$(jq -r '.file // empty' "$rec") || return 1
  [[ $file =~ ^polyforge-android-[0-9A-Za-z.+-]+-arm64\.apk$ && -f $dir/$file && ! -L $dir/$file ]] ||
    { echo "android: $rec 的 file 无效或文件不存在（$file）" >&2; return 1; }
  [[ $(sha256sum "$dir/$file" | cut -d ' ' -f1) == "$(jq -r .sha256 "$rec")" ]] || { echo "android: $file 的 sha256 与 $rec 不同" >&2; return 1; }
  [[ $(stat -c %s "$dir/$file") == "$(jq -r .size "$rec")" ]] || { echo "android: $file 的大小与 $rec 不同" >&2; return 1; }
  jq -e '(.versionCode | type == "number" and . == floor and . > 0) and (.minSdk | type == "number" and . == floor and . >= 21)
    and (.versionName | type == "string" and test("^[0-9A-Za-z.+-]{1,64}$")) and .abi == "arm64-v8a"
    and (.signing | type == "string" and test("^[a-z]{1,16}$")) and (.certSha256 | type == "string" and test("^[0-9a-f]{64}$"))
    and ((has("minHost") | not) or (.minHost | type == "string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[a-z]+\\.[0-9]+)?$")))' "$rec" > /dev/null ||
    { echo "android: $rec 的字段无效" >&2; return 1; }
  jq -c --arg f "$dir/$file" '{kind: "android-apk", file: $f, name: .file,
    payload: ({versionCode, versionName, minSdk, abi, signing, certSha256} + (if has("minHost") then {minHost} else {} end))}' "$rec"
}
android_min_host() {
  local f=$1/app/build.gradle.kts v
  [[ -f $f ]] || { echo "android: 没有 $f" >&2; return 1; }
  v=$(sed -n 's/^val minHost = "\([^"]*\)"[[:space:]]*\(\/\/.*\)\{0,1\}$/\1/p' "$f")
  if [[ $(grep -c 'minHost = ' "$f") != 1 || ! $v =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$ ]]; then
    echo "android: $f 必须有且只有一行顶层 val minHost = \"<版本>\"（得到 '$v'）" >&2
    return 1
  fi
  printf '%s\n' "$v"
}
# shellcheck source=android-source.sh
. "$LIB/android-source.sh"
android_env_source() {
  # shellcheck source=../../android-env.sh
  . "$KIT/../android-env.sh"
}
android_rebuild_same_source() {
  local src=$1 version=$2 release=$3 build_log=$4 same_log=$5 mode=${6:-full}
  local rebuilt=$src/app/build/outputs/apk/debug/app-debug.apk smoke=$src/app/build/outputs/apk/redroid/app-redroid.apk
  local prop=() kinds=() check=()
  [[ $(node "$LIB/release-version.mjs" kind "$version" 2> /dev/null) == dev ]] && prop=(-Ppf.devVersion="$version")
  if [[ $mode == full ]]; then
    kinds=(:app:assembleDebug :app:assembleRedroid)
    check=(same-source --release "$release" --rebuilt "$rebuilt" --smoke "$smoke")
  else
    kinds=(:app:assembleDebug)
    check=(same-source-arm64 --release "$release" --rebuilt "$rebuilt")
  fi
  run_in "$src" "$build_log" ./gradlew --offline --no-daemon --console=plain -q "${kinds[@]}" "${prop[@]}" || return 1
  run_to "$same_log" python3 -I "$LIB/smoke/android-smoke.py" "${check[@]}" || { [[ ! -f $same_log ]] || cat "$same_log"; return 1; }
  dry || cat "$same_log"
}
android_apk_gate() {
  local apk=$1 checker=$2 bt
  bt=$(android_build_tools)
  # shellcheck disable=SC2016
  if dry; then printf '    $ PATH=%s:$PATH python3 -I %s --owner %s\n' "$bt" "$checker" "$apk"; return 0; fi
  [[ -x $bt/aapt2 ]] || { echo "找不到 aapt2（ANDROID_BUILD_TOOLS 或 ~/Android/Sdk/build-tools）" >&2; return 1; }
  PATH="$bt:$PATH" python3 -I "$checker" --owner "$apk"
}
# binfmt's qemu-aarch64 registration is lost when that host reboots.
arm64_runs() {
  local got
  docker rm -f "${PFX}arm64-probe" > /dev/null 2>&1 || true
  got=$(docker run --rm --name "${PFX}arm64-probe" --network none --platform linux/arm64 --entrypoint uname "$1" -m 2>&1)
  [[ $got == aarch64 ]] && return 0
  echo "arm64 容器里 uname -m 是「${got:-空}」，应为 aarch64：Docker 宿主没有注册 binfmt 的 qemu-aarch64（宿主重启后会丢）。重新注册：docker run --privileged --rm tonistiigi/binfmt --install arm64，再重跑 preflight" >&2
  return 1
}
builder_name() { printf 'pf286-%s-builder\n' "$TAG"; }
key_id() {
  openssl pkey -pubin -in "$1" -outform DER 2> /dev/null | sha256sum | cut -c1-16 | sed "s/^/$2-/"
}

CONTEXT_VARS=(MODE VERSION TAG PFX W L CREATED PUBLISHED DIST_CHANNEL SECURITY WANT_COMMIT REHEARSAL MIN_CLIENT FROM DEV_APPS
  LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT LAST_CHANNEL)
need_context() {
  local name
  : "${MODE:=}" "${VERSION:=}" "${TAG:=}" "${PFX:=}" "${W:=}" "${L:=}" "${CREATED:=}"
  : "${PUBLISHED:=}" "${DIST_CHANNEL:=}" "${SECURITY:=false}" "${WANT_COMMIT:=}" "${REHEARSAL:=0}" "${MIN_CLIENT:=}" "${FROM:=}" "${DEV_APPS:=}"
  : "${LAST_VERSION:=}" "${LAST_MODE:=}" "${LAST_RUN:=}" "${LAST_COMMIT:=}" "${LAST_CHANNEL:=}"
  for name in "${CONTEXT_VARS[@]}"; do [[ -v $name ]] || die "CONTEXT_VARS 与 need_context 不一致：$name"; done
  for name in MODE VERSION TAG PFX W L; do [[ -n ${!name:-} ]] || die "缺少运行上下文 $name（请用 dev-release.sh 运行）"; done
  P=$W/source/apps
}

aihub_digest() { grep " $2/aihub\$" "$1/SHA256SUMS" | cut -d ' ' -f1; }
prune_find_args() {
  local first=1 name
  printf '%s\n' '('
  for name in "${PRUNE_NAMES[@]}"; do
    (( first )) || printf '%s\n' -o
    printf '%s\n' -name "$name"
    first=0
  done
  for name in "${PRUNE_PATHS[@]}"; do printf '%s\n' -o -path "./$name"; done
  printf '%s\n' ')' -prune
}
fingerprint_snapshot() {
  local src=$1 out=$2
  local -a prune
  mapfile -t prune < <(prune_find_args)
  (cd "$src" && find . "${prune[@]}" -o -type l -printf 'symlink %p -> %l\n' | LC_ALL=C sort) > "$out/source-symlinks.txt"
  (cd "$src" && find . "${prune[@]}" -o -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) > "$out/source-files.sha256"
  sha256sum "$out/source-files.sha256" | cut -d ' ' -f1 > "$out/source-fingerprint.txt"
  cat "$out/source-fingerprint.txt"
}
assert_snapshot() {
  local w=$1 tmp
  tmp=$(mktemp -d)
  fingerprint_snapshot "$w/source" "$tmp" > /dev/null
  if ! cmp -s "$tmp/source-files.sha256" "$w/source-files.sha256"; then
    diff "$w/source-files.sha256" "$tmp/source-files.sha256" > "$w/snapshot-drift.txt" || true
    rm -rf "$tmp"
    echo "快照在冻结后变了（见 $w/snapshot-drift.txt）" >&2
    return 1
  fi
  rm -rf "$tmp"
}
checkout_clean() {
  local dirty
  dirty=$(git -C "$REPO" status --porcelain 2>&1) || { echo "git status 失败：$dirty"; return 1; }
  [[ -z $dirty ]] && return 0
  echo "工作树不干净：$(wc -l <<< "$dirty") 处改动或未跟踪文件（$(head -n 3 <<< "$dirty" | tr '\n' ' ')…）"
  return 1
}
checkout_detached() {
  local branch
  branch=$(git -C "$REPO" symbolic-ref -q --short HEAD) || return 0
  echo "HEAD 在分支 $branch 上：发布只在专用的 detached 发布 worktree 里跑（README：发布 worktree）"
  return 1
}
head_is() {
  local head
  [[ -n ${1:-} ]] || return 0
  head=$(release_head) || return 1
  [[ $head == "$1" ]] || { echo "HEAD 是 $head，不是 --commit 给的 $1"; return 1; }
}
source_commit() {
  local c
  c=$(head -n 1 "$W/source-commit.txt" 2> /dev/null)
  [[ $c =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || { echo "没有冻结的提交（$W/source-commit.txt；先跑 freeze）" >&2; return 1; }
  printf '%s\n' "$c"
}
resume_source_ok() {
  local frozen=$1 head=$2 outside
  [[ $frozen == "$head" ]] && return 0
  git -C "$REPO" cat-file -e "$frozen^{commit}" 2> /dev/null || { echo "本 checkout 里没有冻结的提交 $frozen"; return 1; }
  outside=$(git -C "$REPO" diff --name-only "$frozen" "$head" -- . ':(exclude)tools/release') || { echo 'git diff 失败'; return 1; }
  [[ -z $outside ]] && return 0
  echo "HEAD $head 与冻结的 $frozen 之间改了 tools/release/ 以外的 $(wc -l <<< "$outside") 个文件（$(head -n 3 <<< "$outside" | tr '\n' ' ')…）"
  return 1
}
# No install scripts: they would build ssh2's .node files, which electron-vite bundles. A link: desktop-smoke.mjs starts
# electron from desktop/, npm hoists it to the root. umask 022: the images' tests read node_modules as node.
snapshot_deps() {
  local src=$1 log=$2 client=$1/apps/desktop ws list=''
  local -a workspaces=()
  if ! dry; then
    list=$(jq -r '.packages | keys[] | select(. != "" and (contains("node_modules") | not))' "$src/package-lock.json") ||
      { echo "读不了 $src/package-lock.json 的 workspaces" >&2; return 1; }
    [[ -z $list ]] || mapfile -t workspaces <<< "$list"
  fi
  run rm -rf "$src/node_modules" || return 1
  note "rm -rf 每个 workspace（package-lock.json）的 node_modules"
  for ws in "${workspaces[@]}"; do rm -rf "${src:?}/$ws/node_modules" || return 1; done
  run_in "$src" "$log-npm-ci.log" flock "$HEAVY_LOCK" npm ci --include=dev --ignore-scripts --no-audit --no-fund || return 1
  if dry || [[ ! -e $client/node_modules/electron ]]; then
    run mkdir -p "$client/node_modules" || return 1
    run ln -s ../../../node_modules/electron "$client/node_modules/electron" || return 1
  fi
  if dry || [[ ! -x $client/node_modules/electron/dist/electron ]]; then
    run_in "$client" "$log-electron-install.log" node node_modules/electron/install.js || return 1
  fi
}
page_text_scan() {
  local web=$1 text hits rc bad=0
  [[ -d $web/assets ]] || { echo "没有 $web/assets（页面没构建？）"; return 1; }
  for text in "${PAGE_FORBIDDEN[@]}"; do
    # grep exits 1 for no match; 2 fails the scan.
    hits=$(grep -rlF --include='*.js' -- "$text" "$web/assets")
    rc=$?
    if (( rc == 0 )); then echo "页面 JS 含「$text」：$(tr '\n' ' ' <<< "$hits")"; bad=1
    elif (( rc != 1 )); then echo "页面 JS 扫描失败（grep 退出码 $rc）"; return 1; fi
  done
  return "$bad"
}
gate_fingerprint() {
  printf 'commit\t%s\n' "$1"
  bash "$LIB/toolchain-fingerprint.sh" "$2"
}
gate_record_rc() {
  awk -F '\t' -v s="$GATE_VERIFY_GROUP.$2" '$1 == "item" && $2 == s { n++; rc = $3 } END { if (n == 1) print rc }' "$1" 2> /dev/null
}
GATE_PUBKEY=$REPO/tools/gate/release-public.pem
gate_result_check() {
  local flaky=() cmd='tools/gate/gate.sh --release --strict --no-reuse'
  if [[ $(node "$LIB/release-version.mjs" kind "${3:-}" 2> /dev/null) == dev ]]; then
    flaky=(--allow-flaky)
    cmd='tools/gate/gate.sh --release'
  fi
  [[ -f $GATE_RECORDS/$1.result ]] ||
    { echo "提交 ${1:0:12} 没有本地门禁的签名结果（$GATE_RECORDS/$1.result）：先在它的 worktree 里跑 $cmd"; return 1; }
  node "$REPO/tools/gate/result.mjs" verify --public-key "$2" --commit "$1" --groups "$REPO/tools/gate/groups.tsv" --release "${flaky[@]}" \
    "$GATE_RECORDS/$1.result"
}

cleanup_prefix() {
  local prefix=$1 item
  [[ $prefix =~ ^pf286-(rh-)?(dev[0-9]+|dev[0-9]{8}-[0-9]+|rc[0-9]+(-[0-9]+)?|v[0-9]+-[0-9]+-[0-9]+)(dev[0-9]+)?- ]] || die "拒绝清理前缀 $prefix"
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* ]]; then docker rm -fv "$item" > /dev/null; fi
  done < <(docker ps -a --format '{{.Names}}')
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* ]]; then docker volume rm "$item" > /dev/null; fi
  done < <(docker volume ls -q)
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* ]]; then docker network rm "$item" > /dev/null; fi
  done < <(docker network ls --format '{{.Name}}')
}
docker_inventory() {
  docker ps -a --format '{{.Names}}' | LC_ALL=C sort > "$1-containers.txt"
  docker volume ls -q | LC_ALL=C sort > "$1-volumes.txt"
  docker network ls --format '{{.Name}}' | LC_ALL=C sort > "$1-networks.txt"
  docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' | LC_ALL=C sort > "$1-images.txt"
  local id
  : > "$1-started.txt"
  for id in $(docker ps -q); do
    docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}}' "$id" >> "$1-started.txt"
  done
  LC_ALL=C sort -o "$1-started.txt" "$1-started.txt"
}

# Hard links into the release state and artifacts: no step may rewrite one in place.
rehearsal_context() {
  DIST_CHANNEL=test DIST_KEY_NAME=test
  DIST_KEY=$W/rehearsal-key/private.pem DIST_PUBKEY=$W/rehearsal-key/public.pem
  STATE_DIR=$W/state ARTIFACTS=$W/artifacts
}
[[ $REHEARSAL != 1 || -z ${W:-} ]] || rehearsal_context
