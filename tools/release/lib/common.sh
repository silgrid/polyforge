# shellcheck shell=bash
# The constants are used by the scripts that source this file.
# shellcheck disable=SC2034
# lib/common.sh: sourced by dev-release.sh, every step script and the unit tests.
#  - this machine's settings (credentials, hosts, local paths) from the release config outside the kit (lib/config.sh,
#    config/release.env.example), mapped to the kit's names below; a missing or wrong config stops here;
#  - constants: the names this release line uses (one place to change them);
#  - pure helpers (unit-tested in test/run-tests.sh): version compare, channel reads and assertions, steps.tsv, run-dir lookup;
#  - dry-run aware runners: in a dry run (DRY=1) they print the command and its arguments instead of running it;
#  - the only reader of the signing key that signs: sign_bundle (stdin of package.mjs).

KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)   # this kit (R)
# The builds and tests never inherit the caller's NODE_ENV: with NODE_ENV=production `npm ci` leaves out devDependencies
# (pf's webui-build then has no tsc) and the client's test servers run in another mode than every lane tested.
unset NODE_ENV
LIB=$KIT/lib
# shellcheck source=config.sh
. "$LIB/config.sh"
release_config_load || exit 1
SCRATCH=$PF_RELEASE_SCRATCH                      # sessions/ (run dirs W) and raw/ (logs L) under it
CH=$PF_RELEASE_DATA_DIR                          # local release data: public/, Caddyfile, artifacts/, deps/
KEY=$PF_RELEASE_SIGNING_KEY                      # signing key: only ever stdin (sign_bundle, sign_channel, scan_with_key)
PUBKEY=$PF_RELEASE_PUBLIC_KEY
PUBLIC=$CH/public                                # served by pf286-dev-bundle-http as /srv
CADDYFILE=$CH/Caddyfile                          # bind-mounted (single file) into pf286-dev-bundle-http
# A release ships one commit: the HEAD of the checkout this kit lives in (its tools/release/; plan-repo §3 10, §4).
# The source, pf (and the AIHub inside it) and the page all come from that commit; dev-release.sh runs in a dedicated,
# clean, detached release worktree (README: 发布 worktree). The freeze archives the commit into W/source.
REPO=$(cd -- "$KIT/../.." && pwd -P)              # the checkout: its HEAD is what a release ships (read only)
APPS=$REPO/apps                                  # its product tree: the self-tests, preflight and precheck read it
# P, the frozen snapshot's product tree ($W/source/apps), is set by need_context: every release step reads only that.
STATE_DIR=${RELEASE_STATE_DIR:-$PF_RELEASE_STATE_DIR}   # last-release.env, last-full.env, releases.tsv, scan-cache/
SESSIONS=${RELEASE_SESSIONS:-$SCRATCH/sessions}   # run dirs W (tests point both elsewhere)
RAW=${RELEASE_RAW:-$SCRATCH/raw}                 # run logs L
LINE=0.3.0                                       # the 286 namespace (image tags 286-devN) covers this version line only
ORIGIN=$PF_RELEASE_LEGACY_ORIGIN                 # the old server of /bundle/dev and /bundle/dev2
CHANNEL=dev2                                     # the old channel: dev.22-25 images update from /bundle/dev2 (legacy format)
DEV_FROZEN=0.3.0-dev.13                          # /bundle/dev must stay this, before and after every publish
# /bundle/dev2 received the old-format double of every release until it was frozen (plan-v2 S4, M-design §5) at the
# last version published there: from dev.29 the Bundle is the TS pf's, which no dev.22–25 runtime can run (CONTRACT
# 附录 D6). Frozen, plan_for drops publish-legacy and the old-format smokes smoke-<arch> (their last hop is this release's
# W/release/dev2, never published now) and preflight asserts both arches of dev2 serve DEV2_FROZEN. Transition code
# (dev.30 deletes it): publish-legacy, smoke.sh, package.mjs's legacy/ and every DEV2_FROZEN branch.
DEV2_FROZEN=0.3.0-dev.28
# The old-format path's start image (smoke-<arch>, lib/smoke/smoke.py): the last dev.22–25 image, as the dev.25 run
# recorded it. From M on the last full image updates from the distribution channel, not /bundle/dev2; while dev2 is not
# frozen every release still reaches dev.22–25 hosts through it (and shows them their migration entry, Settings → 主机「旧版镜像」 from dev.27), so smoke-<arch>
# starts here once FULL_VERSION is past it (12-03, lane BANNER). Transition code: delete with DEV2_FROZEN.
LEGACY_VERSION=0.3.0-dev.25
LEGACY_IMAGE_amd64=polyforge-workstation-kiri:286-dev25-amd64
LEGACY_IMAGE_ID_amd64=sha256:e8d2643780018e2991cc68f069f5efe50f3d448002a5dd067927f8131a841ef2
LEGACY_IMAGE_arm64=polyforge-workstation-kiri:286-dev25-arm64
LEGACY_IMAGE_ID_arm64=sha256:a9fec466fed897ad73cace6c050872e2eb286b664d04c2e534115a2c4f873678
# The M image (dev.26: stage 0 version 1 with its seed, level 1), as the dev.26 run recorded it: smoke-bundle upgrades a
# host of it to this release's real envelope through a local copy of the distribution channel (SEEDLESS). Delete when
# no M host is left (the owner says so).
M_VERSION=0.3.0-dev.26
M_IMAGE_amd64=polyforge-workstation-kiri:286-dev26-amd64
M_IMAGE_ID_amd64=sha256:3a13413d188b3905645572ac3ec35ece1307ece3bf35027e8efa37ed284aaabe
BUNDLE_HTTP=pf286-dev-bundle-http                # the old channel's server: never restarted, never changed by a run
# Caddy for the Linux HTTPS front: pinned by image ID and source digest (plan-v2 §4.2 installer.caddy), shipped as a
# zstd docker save under deps/amd64/ and kept for good in ARTIFACTS/caddy (one file, its name never takes other bytes).
CADDY_IMAGE=caddy:2.10.2-alpine
CADDY_SOURCE=docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
CADDY_IMAGE_ID=sha256:aac61abc4024c323602ccb9ee38bd68b147601f518626b2a055e06944e01c510
KIRI_REPO=polyforge-workstation-kiri             # local tags of the host images: KIRI_REPO:286-devN-<arch>
SSHD_IMAGE=ss-lane-sshd:286
DIND_IMAGE=pf286-sshd-dind:e2e
# The local test channel of smoke-local's installer modes and ssh-e2e (msmoke.py local-channel, INTEG2 dev.27): a
# seedless image's first boot downloads its Bundle from channel.json, so those stations get an image whose channel.json
# names a Caddy (host network) on the gateway address of a network of this subnet: a host address every container
# reaches, the DinD's inner ones too (their own pools are 172.17+/192.168), never the live channel.
LOCAL_CHANNEL_SUBNET=10.213.57.0/24
RUN_LOCK=${RELEASE_RUN_LOCK:-/tmp/pf286-dev-release.lock}   # one release at a time (tests use their own)
HEAVY_LOCK=${RELEASE_HEAVY_LOCK:-/tmp/pf286-release-heavy.lock}   # heavy tasks (tests, builds, smokes) one at a time
ARCHES=(arm64 amd64)
# Base image B (kiri/base/Containerfile; plan-v2 §6, M-design §6 R row): built once per level and reused by ID.
# ARTIFACTS/base/L<level>/<arch>/{oci/ (OCI layout: the build context the host image is built FROM), base.json}.
ARTIFACTS=${RELEASE_ARTIFACTS:-$CH/artifacts}
BASE_LEVEL=3                                     # the level of B (O4: M = 1; dev.27 = 2, apt security refresh; dev.29 = 3, curl + govulncheck)
BUNDLE_REQUIRES_BASE=1                           # requires.base of every Bundle: level-1 (dev.26) hosts still take them
STAGE0=2                                         # the host image's stage 0 version (base.json stage0; boot/CONTRACT.md 附录 B)
IMAGE_GATES=8                                    # test-in-image.sh --host's gates (images: all must pass, QEMU too)
DEV_KEY_ID=dev-1a312310322d2bf5                  # the dev channel's key id (envelope.mjs key-id --name dev)
# Test and packaging fixtures, copied (cp -a, sha256 checked; originals kept) into the channel task's deps/:
# deps/SHA256SUMS + SYMLINKS.txt cover them, deps/SOURCES.tsv names where each came from. preflight checks the sums.
DEPS=$CH/deps
export PLAYWRIGHT_BROWSERS_PATH=$DEPS/playwright
LINUX_LIBS_SYSROOT=$DEPS/linux-libs/root              # Electron's runtime libraries, unpacked as a sysroot
DESKTOP_LIBS=$DEPS/gtk/usr/lib/x86_64-linux-gnu:$LINUX_LIBS_SYSROOT/usr/lib/x86_64-linux-gnu
RCODESIGN=$DEPS/rcodesign/apple-codesign-0.29.0-x86_64-unknown-linux-musl/rcodesign
# package:mac's DMG beside the zip (owner 2026-12-03; V/client/scripts/mac-dmg.mjs, PF_DMG_TOOLS): libdmg-hfsplus `dmg` and
# `hfsplus` built from mozilla/libdmg-hfsplus e18579b3 (V/client/README.md has the build) and hfsprogs' mkfs.hfsplus
# (copied from /usr/sbin; needs the system libcrypto.so.3).
DMG_TOOLS=$DEPS/dmg-tools/bin
KIRI_RUNTIME_ARCHIVE=$DEPS/kiri/Kiri-0.3.0-arm64.tar.gz
CERTUTIL=$DEPS/trust-tools/usr/bin/certutil
# 对外访问's Headscale e2e (lib/smoke/tailscale-e2e.py, smoke-local): a pkgs.tailscale.com mirror of 1.104.7 (its real
# signatures, checked by the station against Tailscale's pinned roots) and Headscale 0.29.8 (sha256 pinned in the e2e).
TS_E2E_MIRROR=$DEPS/tailscale-e2e/mirror
TS_E2E_HEADSCALE=$DEPS/tailscale-e2e/headscale/headscale_0.29.8_linux_amd64
# Build outputs and dependencies, never part of the snapshot's fingerprint: these names anywhere, and PRUNE_PATHS (the
# client's electron-builder output; a tracked directory may be called release, tools/release and workflows/release are).
PRUNE_NAMES=(node_modules out .cache test-results .build .swiftpm)
PRUNE_PATHS=(apps/client/release)
# The release integration gate (owner 12-04): precheck.sh --gates runs the verify step's checks (VERIFY_ITEMS,
# lib/verify-items.sh) on an archive of HEAD and records the result here, GATE_RECORDS/<commit>.txt; the verify step
# reuses a record whose fingerprint (commit, root lockfile, Node, npm, Go, Playwright) is its own and whose checks all
# ended 0, else it runs them all.
GATE_RECORDS=${RELEASE_GATE_RECORDS:-$CH/gate-records}
VERIFY_ITEMS=(typecheck test-unit test-browser test-e2e-workstation test-desktop test-local service-typecheck service-test
  kiri-bundle-test boot-test launcher-test channel-test migrate-test site-test)
# The built page's JavaScript must not carry these (bundle-check on the Bundle's web/, precheck on a fresh build:web).
PAGE_FORBIDDEN=('工作站' '客户端' 'randomUUID')
# Self-hosted distribution channel (plan-distribution v2 §4; kit and VM tooling in vm/, README: 分发频道).
VM_KIT=$KIT/vm
VM_IP=$PF_RELEASE_VM_HOST
DL_ORIGIN=$PF_RELEASE_DL_ORIGIN
SITE_ORIGIN=$PF_RELEASE_SITE_ORIGIN
PUB_USER=$PF_RELEASE_VM_PUB_USER                 # the publishing account: forced command pf-channel-ssh, no shell
PUB_SSH_KEY=${PUB_SSH_KEY:-$PF_RELEASE_VM_PUB_KEY}
MIRROR=${MIRROR:-$PF_RELEASE_MIRROR}             # root/ (pf-channel root = VM /srv/polyforge), snapshots/
MIRROR_ROOT=$MIRROR/root                         # the mirror's pf-channel root (the VM's /srv/polyforge)
PF_CHANNEL=$VM_KIT/files/pf-channel             # the same program runs on the VM, the mirror and the rehearsal
STAGE_MJS=$VM_KIT/lib/stage.mjs
# The channel steps publish DIST_CHANNEL (no default: dev-release.sh --channel or the caller names it), signed with
# DIST_KEY under key name DIST_KEY_NAME and checked with DIST_PUBKEY. dev/stable use the bundle key; test a throwaway.
DIST_CHANNEL=${DIST_CHANNEL:-}
DIST_KEY=${DIST_KEY:-$KEY}
DIST_PUBKEY=${DIST_PUBKEY:-$PUBKEY}
DIST_KEY_NAME=${DIST_KEY_NAME:-$DIST_CHANNEL}
DIST_MAX_DISK_PCT=${DIST_MAX_DISK_PCT:-85}       # publish-vm refuses a VM disk fuller than this

# ---------------------------------------------------------------- messages
die() { printf '错误：%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# ---------------------------------------------------------------- the step plan
# Every check that can fail a release runs before publish: the smokes upgrade online from a local staging channel
# serving the signed W/release, so a failed smoke stops the run with /bundle/dev2 untouched.
# site: only the home page (SITEONLY): stage --site-only builds it from the channel's live envelopes, then the same
# rehearse and publish-vm; no build, no signing, no envelope, no index, no handoff state.
# Release types (SEEDLESS, owner 12-03): images carry no Bundle, so the three artefacts go out on their own rhythm:
#   bundle  frequent: the signed Bundles only (+ /bundle/dev2 while not frozen). Smoked against the images hosts run:
#           smoke-bundle (the M image and the last seedless image take this release's real envelope from a local copy
#           of the channel), and the old-format path (smoke-amd64) while dev2 is not frozen. Never publishes a client
#           app or an APK.
#   app     the Mac app (on the last image release's image) and the Android APK, each behind its gate (mac's checks,
#           android-smoke, knob-audit). No Bundle, no image.
#   image   rare (level bump, stage 0 fix, security): B, both host images, Caddy, the installer, the Mac app with the new
#           image; every image smoke. The Bundle is packaged as the smokes' input (signed, never staged).
#   full    image + bundle + app at once (dev.27, the first seedless release).
plan_for() {   # plan_for MODE: the steps in order (publish-legacy and the old-format smokes only while dev2 is not frozen)
  local legacy=publish-legacy amd=smoke-amd64 arm=smoke-arm64
  [[ -z $DEV2_FROZEN ]] || legacy='' amd='' arm=''
  case $1 in
    site) echo stage rehearse publish-vm ;;
    bundle) echo preflight baseline freeze deps verify pf package bundle-check migrate-e2e $amd smoke-bundle knob-audit stage \
                 gates rehearse $legacy publish-vm prune-vm docker-restore secret-scan handoff ;;
    app) echo preflight baseline freeze deps verify mac android-smoke knob-audit stage gates rehearse publish-vm prune-vm \
              docker-restore secret-scan handoff ;;
    image) echo preflight baseline freeze deps verify verify-installer pf package bundle-check migrate-e2e base images caddy installer \
                mac smoke-local ssh-e2e drill smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm \
                docker-restore secret-scan handoff ;;
    full) echo preflight baseline freeze deps verify verify-installer pf package bundle-check migrate-e2e base images caddy \
               installer mac smoke-local ssh-e2e drill $amd $arm smoke-bundle android-smoke knob-audit stage \
               gates rehearse $legacy publish-vm prune-vm docker-restore secret-scan handoff ;;
    *) return 1 ;;
  esac
}
# stage_kinds MODE: the channel items a release type stages (stage.sh): bundle-envelope, image (base, deps, installer,
# key), mac (mac-app), android (android-apk, when this version has a pinned APK).
stage_kinds() {
  case $1 in
    bundle) echo bundle-envelope ;;
    app) echo mac android ;;
    image) echo image mac ;;
    full) echo bundle-envelope image mac android ;;
    *) return 1 ;;
  esac
}
stages_kind() { [[ " $(stage_kinds "$1") " == *" $2 "* ]]; }   # stages_kind MODE KIND
builds_images() { [[ $1 == image || $1 == full ]]; }              # B, host images, Caddy, installer: last-full.env
in_plan() { [[ " $(plan_for "$1") " == *" $2 "* ]]; }              # in_plan MODE STEP
# mac_base_dir VERSION: the Mac export (export-base.mjs: base.json + base.tar.zst) of the host image VERSION built,
# archived by its image/full run's mac step; an app run packages the app on it (the last image release, FULL_VERSION).
mac_base_dir() { printf '%s/image/%s/arm64\n' "$ARTIFACTS" "$1"; }
# bundle_component ROOT CHANNEL ARCH NAME: the path of component NAME's ZIP in a pf-channel root (the mirror): the live
# bundle/<arch>/manifest.json verified with PUBKEY (key id, channel), the blob's sha256 checked. An app run (no package
# step) smokes its clients against the channel's live Bundle this way.
bundle_component() {
  local root=$1 ch=$2 arch=$3 name=$4 pointer sha blob
  pointer=$root/dl/channels/$ch/bundle/$arch/manifest.json
  node "$P/workstation/channel/envelope.mjs" verify --public-key "$PUBKEY" --key-id "$DEV_KEY_ID" --channel "$ch" "$pointer" > /dev/null ||
    { echo "$pointer 验签失败" >&2; return 1; }
  sha=$(jq -r .payload "$pointer" | base64 -d | jq -r --arg n "$name" '.components[] | select(.name == $n) | .sha256')
  [[ $sha =~ ^[0-9a-f]{64}$ ]] || { echo "$pointer 没有组件 $name" >&2; return 1; }
  blob=$root/dl/channels/$ch/blobs/sha256/$sha
  [[ $(sha256sum "$blob" 2> /dev/null | cut -d ' ' -f1) == "$sha" ]] || { echo "$blob 缺失或 sha256 不符" >&2; return 1; }
  printf '%s\n' "$blob"
}
# latest_alias REL FILE: the stable URL a pointer's series gets (LATEST: mac, android, installer, base/amd64 of the dev
# and stable channels, the ones dl-block.caddy routes; a Bundle has none, the test channel answers 404) and where it
# must redirect: "<url> <target>"; nothing for a pointer without an alias.
latest_alias() {
  local rel=$1 file=$2 ch series
  [[ $rel =~ ^dl/channels/(dev|stable)/(mac|android|installer|base/amd64)/manifest\.json$ ]] || return 0
  ch=${BASH_REMATCH[1]} series=${BASH_REMATCH[2]}
  [[ $file =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || return 1
  printf '%s/channels/%s/%s/latest %s/channels/%s/%s/%s\n' "$DL_ORIGIN" "$ch" "$series" "$DL_ORIGIN" "$ch" "$series" "$file"
}
step_script() {   # step_script STEP [MODE]: the script (and its argument) under lib/steps
  case $1 in
    stage) if [[ ${2:-} == site ]]; then echo 'stage.sh --site-only'; else echo stage.sh; fi ;;
    smoke-amd64|smoke-arm64) printf 'smoke.sh %s\n' "${1#smoke-}" ;;
    *) printf '%s.sh\n' "$1" ;;
  esac
}
step_title() {   # step_title STEP [MODE]
  [[ ${2:-} != site || $1 != stage ]] || { echo '只发主页：用镜像目录里线上签好的 mac/android 信封 build 主页，与线上逐个比较，只上传变了的 site/ 文件（不签名、不读私钥）'; return 0; }
  case $1 in
    preflight) echo "前置检查：发布 worktree（干净、detached、HEAD = --commit）、工具、密钥权限与 key id、/bundle/dev 冻结、dev2 ${DEV2_FROZEN:+冻结在 }${DEV2_FROZEN:-未冻结}且本版本更新、频道镜像目录与 VM、caddy 钉值、上次发布状态" ;;
    baseline) echo '记录 Docker 基线（容器、卷、网络、镜像、在用容器启动时间）' ;;
    freeze) echo '冻结发布提交：git archive HEAD（整仓）→ W/source，记 W/source-commit.txt，算指纹，git diff --name-status 对比上次发布的提交' ;;
    deps) echo '快照依赖：仓库根 npm ci（workspaces 的唯一锁文件，不跑安装脚本）+ Electron 二进制' ;;
    verify) echo '核心全量 14 项（typecheck、unit、browser、e2e:workstation、desktop、local、service、kiri/bundle/boot/launcher/channel/migrate/site 测试；INTEG 门禁记录指纹一致且全 0 则复用）+ build:web' ;;
    verify-installer) echo '安装器测试 WORKSTATION_TEST_REAL_COMPOSE=1' ;;
    pf) echo 'pf 制品：TS pf（快照的 build.mjs，两架构同一份字节）与每架构的 AIHub（W/source.tar 的 make dev-build），workflows、skills/polyforge 与 skills/output-format 取自同一提交' ;;
    package) echo "package.mjs：每架构 4 个组件 + 签名 Bundle 信封（requires.base $BUNDLE_REQUIRES_BASE、stage0 $STAGE0、security）+ dev2 老格式（私钥只走 stdin）" ;;
    bundle-check) echo 'Bundle 核对：信封验签、组件 sha/size/tree、pf、station（含 launcher、迁移工具）与快照逐字节、web、老格式 ≡ 组件、禁用文案、导出脚本登记' ;;
    migrate-e2e) echo 'v0.2 → v0.3 迁移端到端：v0.2.4 工作站（内置、外部 AIHub）导出 → 本版本主机「数据迁移」经 SSH 从旧容器取包 → 导入 → 续聊、文件、recall、续跑 → 撤销 → 重导；v0.3 → v0.3；两台容器「机器」之间的传输（续传、断网、取消、拒钥、IPv6、同机直写与命名卷退回）；面板五步的浏览器 e2e（真 station）' ;;
    base) echo "基础镜像 B（level $BASE_LEVEL）：已存档就核对复用，没有才构建（ARTIFACTS/base/L$BASE_LEVEL/<arch>/oci）" ;;
    images) echo '无种子主机镜像（两个架构）：FROM B + stage 0（stage0 2），门禁 test-in-image.sh --host（真 dev key，8 道含本地测试频道首启），Env 对比，amd64 导出 zstd' ;;
    caddy) echo 'Caddy 镜像：zstd docker save 存档（不可变），核对镜像 ID 与来源 digest' ;;
    installer) echo 'Linux 主机安装包：package-installer.sh --base --caddy --caddy-source --channel' ;;
    mac) echo 'Mac 包（只带镜像，首启联网下载 Bundle）：image/full 用本次 arm64 镜像 export-base 并存档，app 用上次镜像发布的存档；package:mac、verify-mac、test:desktop、交付目录' ;;
    smoke-local) echo 'smoke-local：安装包里的 http/https/http-remote、aihub（本地频道装本版本 Bundle）、upgrade、rollback-broken、legacy-adopt（dev.25 起点）、revert，对外访问 e2e（amd64，本地测试频道）' ;;
    ssh-e2e) echo 'SSH e2e：DinD 真装主机（本次安装器与镜像，本地频道装本版本 Bundle）与自动安装 Docker' ;;
    drill) echo 'arm64 演练（QEMU）：dev.25 镜像的卷被本版本镜像接管（从本地测试频道取 Bundle），离线 revert 后 dev.25 镜像照常启动' ;;
    smoke-bundle) echo "Bundle 冒烟：本次真实签名信封放进本地频道副本；M 镜像（$M_VERSION）主机在线升级到本版本，现有无种子镜像空卷首启直接装本版本（amd64）" ;;
    publish-legacy) echo '老格式双发：package.mjs 的 legacy/ 三个文件发到 /bundle/dev2，前后断言 /bundle/dev，在线核对' ;;
    stage) echo '分发频道：items.json → 签信封（私钥只走 stdin）→ 用签好的 mac 信封 build 主页 → 一次上传（PROMOTE.json + 文件）' ;;
    gates) echo "安全门（上传的字节）：密钥扫描（签名私钥只走 stdin、嵌套压缩包、按 sha256 缓存）、信任链与信封、knob-audit、APK、vm-check（只读）、无种子镜像（stage0 $STAGE0）" ;;
    rehearse) echo '分发频道：在镜像目录的一次性副本上用同一个 pf-channel 完整 promote、验签、修剪 dry-run、回退演练' ;;
    publish-vm) echo '分发频道：VM 快照 → rsync 到 incoming → promote → 公网 HTTPS 后检查（含 latest 别名 302，失败即 revert，exit 10）→ 镜像目录同步' ;;
    prune-vm) echo '分发频道：VM 与镜像目录 dry-run 删除清单一致、与独立算出的保留集合不相交，再按清单 sha256 确认修剪' ;;
    smoke-amd64) echo '在线升级冒烟 amd64：上次 full 镜像经本地临时频道升级到本版本（发布前）' ;;
    smoke-arm64) echo '在线升级冒烟 arm64（QEMU，本地临时频道，发布前）' ;;
    android-smoke) echo '安卓冷启动冒烟（有 APK 时）：同一源码重建核对发布 APK，x86_64 构建装进全新 Redroid，冷启动、主机列表、手动填写进主机页、撤销清凭据、logcat 无崩溃（≤10 分钟）' ;;
    knob-audit) echo '测试开关审计：产品源码的开关全部登记（lib/knobs.tsv），镜像 Env、compose、Mac 启动参数、发布的 JS 不设也不含，APK 的调试状态与可绕过校验的挂钩' ;;
    docker-restore) echo '清理本次 Docker 资源与 builder，核对容器、卷、网络回到基线' ;;
    secret-scan) echo 'secret-scan：签名私钥、PEM 私钥、GitHub token、密码' ;;
    handoff) echo '生成 BUILD-INFO 与 handoff.md，更新发布状态' ;;
    *) echo '?' ;;
  esac
}

# keep_going_step STEP: a check whose failure dev-release.sh --keep-going records and runs past (RELFLOW C): the smokes
# and end-to-end runs, which only read what earlier steps built. The run then stops before the next other step, with
# every failed check listed at once.
keep_going_step() {
  case $1 in migrate-e2e|smoke-local|ssh-e2e|drill|smoke-amd64|smoke-arm64|smoke-bundle|android-smoke) return 0 ;; *) return 1 ;; esac
}
# step_limits STEP: "<timeout> <stall>" seconds for dev-release.sh's watchdog (run_watched): the timeout about 3× the
# step's longest passing run so far (dev.27 steps.tsv, test/fixtures/dev27-steps.tsv; first builds of B or the v0.2.4
# image included), the stall above the quietest legitimate phase (QEMU tests, docker builds, the VM's re-hash).
step_limits() {
  case $1 in
    verify) echo 5400 900 ;;
    base|images|smoke-local|migrate-e2e) echo 3600 900 ;;
    gates) echo 3600 300 ;;
    publish-vm) echo 3600 600 ;;
    drill|smoke-arm64|mac) echo 2400 900 ;;
    deps|verify-installer|pf|ssh-e2e|smoke-amd64) echo 1800 600 ;;
    smoke-bundle|android-smoke|secret-scan) echo 1200 600 ;;
    preflight|freeze|package|bundle-check|caddy|installer|knob-audit|stage|rehearse|publish-legacy|prune-vm|docker-restore) echo 900 300 ;;
    baseline|handoff) echo 300 120 ;;
    *) return 1 ;;
  esac
}

# ---------------------------------------------------------------- versions
# A release version is LINE-dev.N (0.3.0-dev.23): the channel's Caddy route only serves bundle-X.Y.Z-dev.N ZIPs.
version_valid() { [[ $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-dev\.(0|[1-9][0-9]*)$ ]]; }
version_in_line() { version_valid "$1" && [[ ${1%-dev.*} == "$LINE" ]]; }
version_tag() { printf 'dev%s\n' "${1##*-dev.}"; }   # 0.3.0-dev.23 -> dev23 (run dir, image tag, Docker name prefix)
# version_cmp A B: prints -1, 0 or 1. Both are X.Y.Z or X.Y.Z-dev.N; X.Y.Z ranks after all its dev builds.
# Exit 2 (nothing printed) when either is malformed.
version_cmp() {
  local re='^([0-9]+)\.([0-9]+)\.([0-9]+)(-dev\.([0-9]+))?$' i x y
  local -a a b
  [[ $1 =~ $re ]] || return 2
  a=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[5]:-}")
  [[ $2 =~ $re ]] || return 2
  b=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[5]:-}")
  for i in 0 1 2; do
    x=$((10#${a[i]})) y=$((10#${b[i]}))
    if (( x < y )); then echo -1; return 0; fi
    if (( x > y )); then echo 1; return 0; fi
  done
  if [[ -z ${a[3]} && -z ${b[3]} ]]; then echo 0; return 0; fi
  if [[ -z ${a[3]} ]]; then echo 1; return 0; fi
  if [[ -z ${b[3]} ]]; then echo -1; return 0; fi
  x=$((10#${a[3]})) y=$((10#${b[3]}))
  if (( x < y )); then echo -1; elif (( x > y )); then echo 1; else echo 0; fi
}

# ---------------------------------------------------------------- channel (local files under a public root)
manifest_version() {   # manifest_version DIR: the version in DIR/manifest.json
  local v
  v=$(jq -er .version "$1/manifest.json" 2> /dev/null) || { echo "读不到 $1/manifest.json 的 version" >&2; return 1; }
  printf '%s\n' "$v"
}
manifest_verified() {   # manifest_verified PUBKEY DIR: DIR/manifest.sig is PUBKEY's Ed25519 signature of DIR/manifest.json
  openssl pkeyutl -verify -pubin -inkey "$1" -rawin -in "$2/manifest.json" -sigfile "$2/manifest.sig" > /dev/null 2>&1
}
# assert_dev_frozen ROOT PUBKEY [WANT]: ROOT/bundle/dev/<arch> is WANT (default DEV_FROZEN), signed, for both arches.
assert_dev_frozen() {
  local root=$1 pubkey=$2 want=${3:-$DEV_FROZEN} arch got
  for arch in "${ARCHES[@]}"; do
    got=$(manifest_version "$root/bundle/dev/$arch") || return 1
    [[ $got == "$want" ]] || { echo "/bundle/dev/$arch 是 $got，应为 $want" >&2; return 1; }
    manifest_verified "$pubkey" "$root/bundle/dev/$arch" || { echo "/bundle/dev/$arch 的签名不对" >&2; return 1; }
  done
}
# assert_newer_than_channel ROOT VERSION: VERSION is strictly newer than ROOT/bundle/CHANNEL/<arch> for both arches
# (same version = refused: a run never overwrites a published version).
assert_newer_than_channel() {
  local root=$1 version=$2 arch cur order
  for arch in "${ARCHES[@]}"; do
    cur=$(manifest_version "$root/bundle/$CHANNEL/$arch") || return 1
    order=$(version_cmp "$version" "$cur") || { echo "版本格式不对：$version / $cur" >&2; return 1; }
    [[ $order == 1 ]] || { echo "版本 $version 不比 /bundle/$CHANNEL/$arch 当前的 $cur 新（不允许同号覆盖或回退）" >&2; return 1; }
  done
}
# assert_dev2_frozen ROOT [WANT]: ROOT/bundle/CHANNEL/<arch> is WANT (default DEV2_FROZEN) for both arches (preflight,
# once dev2 is frozen: it must still serve the last version published there).
assert_dev2_frozen() {
  local root=$1 want=${2:-$DEV2_FROZEN} arch got
  for arch in "${ARCHES[@]}"; do
    got=$(manifest_version "$root/bundle/$CHANNEL/$arch") || return 1
    [[ $got == "$want" ]] || { echo "/bundle/$CHANNEL/$arch 是 $got，冻结值是 $want" >&2; return 1; }
  done
}
# publish_action DEST RELEASE VERSION: what publishing RELEASE (a signed release/<channel>/<arch> dir of VERSION) into
# DEST (public/bundle/<channel>/<arch>) means. Prints "publish" (DEST is older), "skip" (DEST already serves the very
# same bytes: a resumed publish) or fails (DEST is VERSION with other bytes, or newer).
publish_action() {
  local dest=$1 release=$2 version=$3 cur order archive item
  cur=$(manifest_version "$dest") || return 1
  order=$(version_cmp "$version" "$cur") || return 1
  archive=$(jq -er .archive "$release/manifest.json") || { echo "$release/manifest.json 没有 archive" >&2; return 1; }
  case $order in
    1)
      if [[ -e $dest/$archive ]] && ! cmp -s "$dest/$archive" "$release/$archive"; then
        echo "$dest/$archive 已存在且内容不同，拒绝覆盖" >&2; return 1
      fi
      echo publish ;;
    0)
      for item in "$archive" manifest.sig manifest.json; do
        cmp -s "$dest/$item" "$release/$item" || { echo "$dest 已是 $version 但 $item 不同，拒绝同号覆盖" >&2; return 1; }
      done
      echo skip ;;
    *) echo "$dest 当前 $cur 比 $version 新，拒绝回退" >&2; return 1 ;;
  esac
}

# extra_hop BOOT BEFORE VERSION: BEFORE (what /bundle/CHANNEL served before this release) when a host seeded with BOOT
# first updates online to it, as the owners' hosts did between two full releases; nothing when BEFORE is BOOT or VERSION.
# smoke.sh adds it as a hop, drill.sh as the drill that replays the owner's Mac.
extra_hop() { [[ $2 == "$1" || $2 == "$3" ]] || printf '%s\n' "$2"; }

# ---------------------------------------------------------------- the Mac package's UPGRADE.md
# upgrade_template DIR VERSION: DIR/UPGRADE-<VERSION>.md when this release has its own notes, else DIR/UPGRADE.md.
upgrade_template() {
  if [[ -f $1/UPGRADE-$2.md ]]; then printf '%s\n' "$1/UPGRADE-$2.md"; else printf '%s\n' "$1/UPGRADE.md"; fi
}
# render_upgrade TEMPLATE PREV VIA NEXT ZIP: TEMPLATE with {{PREV}} (the last full release, the owner's package),
# {{VIA}} (what the owner's host ran before this package: the dev2 version before this release, PREV when none came in
# between), {{NEXT}} and {{ZIP}} replaced; fails when a placeholder is left.
render_upgrade() {
  local out
  out=$(sed -e "s/{{PREV}}/$2/g" -e "s/{{VIA}}/$3/g" -e "s/{{NEXT}}/$4/g" -e "s/{{ZIP}}/$5/g" "$1") || return 1
  [[ $out != *'{{'* ]] || { echo "$1 还有未替换的占位符" >&2; return 1; }
  printf '%s\n' "$out"
}

# ---------------------------------------------------------------- steps.tsv: step, rc, started, ended, log (append only)
steps_record() { printf '%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" >> "$1"; }
steps_last_rc() {   # steps_last_rc FILE STEP: the step's latest exit code, empty when it never ran
  [[ -f $1 ]] || return 0
  awk -F '\t' -v s="$2" '$1 == s { rc = $2 } END { if (rc != "") print rc }' "$1"
}
# resume_check FILE STEP PLAN...: STEP is in PLAN and every PLAN step before it last ended with 0.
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
# find_run SESSIONS TAG: the newest run directory <UTC>-286-<TAG>-<4 hex> holding a release.env
find_run() {
  local d last=
  for d in "$1"/*-286-"$2"-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]; do
    [[ -f $d/release.env ]] && last=$d
  done
  [[ -n $last ]] && printf '%s\n' "$last"
}
new_run_name() { printf '%s-286-%s-%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$1" "$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"; }

# ---------------------------------------------------------------- env files (KEY=value, printf %q quoted)
env_write() {   # env_write FILE NAME...: the named variables' current values
  local file=$1 name
  shift
  : > "$file"
  for name in "$@"; do printf '%s=%q\n' "$name" "${!name-}" >> "$file"; done
}
env_load() {   # env_load FILE: only NAME=value lines are read
  local line
  [[ -f $1 ]] || return 1
  while IFS= read -r line; do
    [[ $line =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || continue
    eval "${line%%=*}=${line#*=}"
  done < "$1"
}

# ---------------------------------------------------------------- dry-run aware runners
dry() { [[ ${DRY:-0} == 1 ]]; }
shq() { local out='' a; for a in "$@"; do out+="$(printf '%q' "$a") "; done; printf '%s' "${out% }"; }
note() { if dry; then printf '    # %s\n' "$*"; fi; }   # a dry-run explanation line
run() { if dry; then printf '    $ %s\n' "$(shq "$@")"; else "$@"; fi; }
run_to() {   # run_to LOG CMD...: CMD's stdout and stderr into LOG (never a pipe); CMD's exit code
  local log=$1
  shift
  if dry; then printf '    $ %s > %s 2>&1\n' "$(shq "$@")" "$log"; else "$@" > "$log" 2>&1; fi
}
link_into() {   # link_into SRC DEST: DEST holds SRC's bytes — a hard link, or, when they lie on different filesystems
  # (ARTIFACTS under the home, the run directory on another mount), a copy compared byte for byte
  ln "$1" "$2" 2> /dev/null && return 0
  cp --preserve=mode,timestamps "$1" "$2" && cmp -s "$1" "$2"
}
run_in() {   # run_in DIR LOG CMD...: as run_to, in DIR
  local dir=$1 log=$2
  shift 2
  if dry; then printf '    $ (cd %s && %s) > %s 2>&1\n' "$dir" "$(shq "$@")" "$log"; else (cd "$dir" && "$@") > "$log" 2>&1; fi
}
run_from() {   # run_from IN LOG CMD...: as run_to, with IN as CMD's stdin
  local in=$1 log=$2
  shift 2
  if dry; then printf '    $ %s < %s > %s 2>&1\n' "$(shq "$@")" "$in" "$log"; else "$@" < "$in" > "$log" 2>&1; fi
}
check() {   # check WHAT CMD...: CMD must succeed (a dry run prints WHAT)
  local what=$1
  shift
  if dry; then printf '    ? %s\n' "$what"; elif ! "$@"; then die "检查失败：$what"; fi
}
dryval() {   # dryval PLACEHOLDER CMD...: CMD's output, or PLACEHOLDER in a dry run
  local placeholder=$1
  shift
  if dry; then printf '%s' "$placeholder"; else "$@"; fi
}

# ---------------------------------------------------------------- per-step watchdog (RELFLOW D)
now_ms() { local t=${EPOCHREALTIME//[.,]/}; printf '%s\n' "$(( t / 1000 ))"; }
# session_procs SID: "pid ppid comm" of every process in session SID.
session_procs() {
  local p stat rest
  local -a fields
  for p in /proc/[0-9]*; do
    { read -r stat < "$p/stat"; } 2> /dev/null || continue
    rest=${stat##*) }
    read -r -a fields <<< "$rest"   # state ppid pgrp session …
    [[ ${fields[3]} == "$1" ]] || continue
    stat=${stat#*(}
    printf '%s %s %s\n' "${p#/proc/}" "${fields[1]}" "${stat%)*}"
  done
}
# watch_signature SID LOG PROGRESS_FILE: "<signature> <waiting>": the signature changes when LOG grows, PROGRESS_FILE
# changes or a process of the session read or wrote (rchar + wchar); waiting 1 while a process of the session is a
# flock(1) without a child (still waiting for its lock).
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
# run_watched LOG TIMEOUT STALL CMD...: CMD in a session of its own (setsid), stdout and stderr appended to LOG, stdin
# /dev/null, RELEASE_PROGRESS_FILE=LOG.progress in its environment (a step may touch it as an explicit progress mark).
# Progress = LOG grew, LOG.progress changed, or the session's processes read or wrote (rchar + wchar). Time spent
# waiting for a lock (a flock(1) of the session without a child: HEAVY_LOCK held by another task) is neither a stall
# nor counted against TIMEOUT. More than TIMEOUT seconds of work: 124; STALL seconds without progress: 125. Then the
# whole session gets SIGTERM, RELEASE_WATCH_GRACE (10) seconds later SIGKILL; LOG ends with a 看门狗 line and the
# session's processes as they were, LOG.watchdog holds the reason. Otherwise CMD's own exit code.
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
    # a finished step is noticed within 0.2 s; the signature is taken once per tick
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

# sign_bundle LOG PACKAGE_MJS ARGS...: package.mjs with the signing key on its stdin, output appended to LOG.
# The key never goes into argv, the environment, a copy or a log; xtrace is refused so no shell trace shows the call.
sign_bundle() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝签名'
  if dry; then printf '    $ node %s < %s >> %s 2>&1\n' "$(shq "$@")" "$KEY" "$log"; return 0; fi
  node "$@" < "$KEY" >> "$log" 2>&1
}

# scan_with_key LOG ARGS...: lib/gates/secret-scan.py with the channel's signing key DIST_KEY (dev: the bundle key KEY)
# on its stdin (gates step, gate 1), stdout and stderr appended to LOG, as sign_channel: never argv, environment, a copy
# or a log; xtrace refused.
scan_with_key() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝读私钥'
  if dry; then printf '    $ python3 -I %s < %s >> %s 2>&1\n' "$(shq "$LIB/gates/secret-scan.py" "$@")" "$DIST_KEY" "$log"; return 0; fi
  python3 -I "$LIB/gates/secret-scan.py" "$@" < "$DIST_KEY" >> "$log" 2>&1
}
# android_build_tools: the build-tools directory with aapt2 (ANDROID_BUILD_TOOLS, else the newest under the SDK's
# default place ~/Android/Sdk/build-tools).
android_build_tools() {
  if [[ -n ${ANDROID_BUILD_TOOLS:-} ]]; then printf '%s\n' "$ANDROID_BUILD_TOOLS"; return 0; fi
  find "$HOME/Android/Sdk/build-tools" -mindepth 1 -maxdepth 1 -type d 2> /dev/null | sort -V | tail -n 1
}

# ---------------------------------------------------------------- distribution channel helpers (vm/, steps stage …)
# sign_channel LOG ARGS...: stage.mjs build with DIST_KEY on its stdin, output appended to LOG (as sign_bundle).
sign_channel() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝签名'
  if dry; then printf '    $ node %s < %s >> %s 2>&1\n' "$(shq "$STAGE_MJS" "$@")" "$DIST_KEY" "$log"; return 0; fi
  node "$STAGE_MJS" "$@" < "$DIST_KEY" >> "$log" 2>&1
}
# dist_check CHANNEL KEY_NAME PUBKEY: the channel may be signed this way. dev/stable: key name = channel; test: never
# the real key (its public key must differ from PUBKEY, and stage verifies every envelope with the given public key).
dist_check() {
  local channel=$1 name=$2 pub=$3
  case $channel in
    dev|stable) [[ $name == "$channel" ]] || { echo "频道 $channel 的密钥名必须是 $channel（得到 '$name'）" >&2; return 1; } ;;
    test) [[ $name == test ]] || { echo "test 频道的密钥名必须是 test" >&2; return 1; }
          [[ -f $pub ]] || { echo "没有公钥 $pub" >&2; return 1; }
          if cmp -s "$pub" "$PUBKEY"; then echo 'test 频道不得使用正式签名密钥' >&2; return 1; fi ;;
    *) echo "未知频道：'$channel'（dev、stable、test）" >&2; return 1 ;;
  esac
}
need_channel_context() {
  local name
  for name in W L VERSION DIST_CHANNEL DIST_KEY DIST_PUBKEY DIST_KEY_NAME; do
    [[ -n ${!name:-} ]] || die "缺少频道上下文 $name"
  done
  dist_check "$DIST_CHANNEL" "$DIST_KEY_NAME" "$DIST_PUBKEY" || die '频道与密钥不匹配'
  CW=$W/channel   # this run's channel work dir: run, upload/, plan.json, rehearse/, vm-*.json
  P=$W/source/apps   # the frozen product tree (freeze; a site run's stage)
}
channel_run_name() {   # channel_run_name CHANNEL VERSION: <UTC>-<channel>-<version with . and + as ->
  local v=${2//[.+]/-}
  printf '%s-%s-%s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$1" "${v,,}"
}
pub_ssh() {   # pub_ssh VERB ARGS...: the forced command on the VM (stdin passes through)
  ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i "$PUB_SSH_KEY" \
    "$PUB_USER@$VM_IP" "$*"
}
# --partial, not --partial-dir: a partial-dir is created next to the run (incoming/.rsync-partial) and stays behind;
# an interrupted file kept under its own name is harmless, promote checks every sha256 and a rerun completes it.
pub_rsync() {   # pub_rsync SRC_DIR RUN: SRC_DIR/ into /srv/polyforge/incoming/RUN/ (rrsync -wo on the VM)
  rsync -a --partial \
    -e "ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i $PUB_SSH_KEY" \
    "$1/" "$PUB_USER@$VM_IP:$2/"
}
pfc_at() {   # pfc_at ROOT VERB ARGS...: pf-channel against a local root (mirror, rehearsal)
  local root=$1
  shift
  PF_CHANNEL_ROOT=$root python3 -I "$PF_CHANNEL" "$@"
}
# channel_view STATUS_JSON CHANNEL: the comparable part of a `pf-channel status --json` (pointer and file sha256s).
channel_view() {
  jq -S --arg c "$2" '.channels[$c] // {pointers:{},files:{}} | {pointers: (.pointers | map_values(.sha256)),
    files: (.files | map_values({sha256, size})), unknown: (.unknown // [])}' "$1"
}
# channel_view_resume STATUS_JSON CHANNEL PLAN_JSON: channel_view without this run's own files where they already have
# the plan's bytes (left by an earlier, reverted or interrupted attempt of the same run: a resume skips them).
channel_view_resume() {
  jq -S --arg c "$2" --slurpfile p "$3" '.channels[$c] // {pointers:{},files:{}} | {pointers: (.pointers | map_values(.sha256)),
    files: (.files | map_values({sha256, size}) | with_entries(select(.key as $k | ($p[0].files[$k].sha256 // null) != .value.sha256))),
    unknown: (.unknown // [])}' "$1"
}
# live_index_version ROOT CHANNEL: the version of ROOT/dl/channels/CHANNEL/index.json's payload (unverified: only names
# the run; the page is built from envelopes site/build.mjs verifies).
live_index_version() {
  local f=$1/dl/channels/$2/index.json
  [[ -f $f ]] || { echo "没有 $f（频道还没上线）" >&2; return 1; }
  jq -er .payload "$f" | base64 -d | jq -er .version
}
# site_only_guard CW: CW (W/channel) is a site-only stage and nothing else: plan.json siteOnly, no files, pointers only
# site/<path>; PROMOTE.json items only those same site/ paths; upload/ holds PROMOTE.json and files/site/** only.
# Prints what sneaked in and fails otherwise. dev-release.sh site runs it before rehearse and before publish-vm.
site_only_guard() {
  local cw=$1 re='^site/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}(/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}){0,7}$' bad
  [[ -f $cw/plan.json && -f $cw/upload/PROMOTE.json ]] || { echo "只发主页：$cw 里没有 plan.json 或 upload/PROMOTE.json" >&2; return 1; }
  jq -e '.siteOnly == true and .noop == false' "$cw/plan.json" > /dev/null || { echo '只发主页：plan.json 不是只发主页的 stage' >&2; return 1; }
  bad=$(jq -r --arg re "$re" '(.files // {} | keys[]), (.pointers // {} | keys[] | select(test($re) | not))' "$cw/plan.json") ||
    { echo '只发主页：plan.json 读不了' >&2; return 1; }
  [[ -z $bad ]] || { echo "只发主页：plan.json 里有非主页条目：$bad" >&2; return 1; }
  bad=$(jq -r --arg re "$re" '.items[].path | select(test($re) | not)' "$cw/upload/PROMOTE.json") ||
    { echo '只发主页：PROMOTE.json 读不了' >&2; return 1; }
  [[ -z $bad ]] || { echo "只发主页：PROMOTE.json 里有非主页条目：$bad" >&2; return 1; }
  [[ $(jq -cS '[.items[].path] | sort' "$cw/upload/PROMOTE.json") == "$(jq -cS '.pointers | keys | sort' "$cw/plan.json")" ]] ||
    { echo '只发主页：PROMOTE.json 与 plan.json 的路径不同' >&2; return 1; }
  bad=$(cd "$cw/upload" && find . -mindepth 1 ! -path ./PROMOTE.json ! -path ./files ! -path ./files/site ! -path './files/site/*')
  [[ -z $bad ]] || { echo "只发主页：upload/ 里有主页以外的东西：$bad" >&2; return 1; }
  bad=$(cd "$cw/upload" && find files/site -mindepth 1 ! -type f ! -type d)
  [[ -z $bad ]] || { echo "只发主页：upload/ 里有非普通文件：$bad" >&2; return 1; }
}
# status_problems STATUS_JSON CHANNEL: files whose bytes differ from the ledger, unledgered or unknown files.
status_problems() {
  jq -r --arg c "$2" '.channels[$c] // {files:{}} | ((.files | to_entries[] | select(.value.mismatch or .value.unledgered)
    | .key), (.unknown // [])[])' "$1"
}

# ---------------------------------------------------------------- M: host images, base image B, channel.json
host_tag() { printf '%s:286-%s-%s\n' "$KIRI_REPO" "$TAG" "$1"; }    # host_tag ARCH: this run's host image tag
base_dir() { printf '%s/base/L%s/%s\n' "$ARTIFACTS" "$BASE_LEVEL" "$1"; }   # base_dir ARCH: B's archive directory
# The Android APK a release publishes (the channel's android series, plan-v2 §4.2), archived per release version:
# ARTIFACTS/android/<version>/{<file>, android.json {file, sha256, size, versionCode, versionName, minSdk, abi,
# signing, certSha256, source[, minHost, sourceSha256, sourceTree]}} (lib/android-pin.sh writes it from aapt2 and
# apksigner; minHost from the source tree, android_min_host). Keyed by the release version,
# so a later release never sends the same APK again. android_item VERSION prints stage.mjs's android-apk item (the
# channel file name is the record's; payload = the APK's own fields), nothing when the release has no APK, and fails
# when the file is not the recorded bytes or the record is malformed.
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
# android_min_host TREE: the oldest host Bundle the APK built from TREE pairs with: the one top-level line
# `val minHost = "<X.Y.Z[-word.N]>"` of TREE/app/build.gradle.kts (V/android, AND4 owns the value). android-pin.sh
# records it as minHost; the android envelope carries it and the home page shows 「主机需 <minHost> 或更新」.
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
# android_snapshot SRC DEST: the Android source tree SRC (V/android layout) copied to DEST without build outputs, Gradle
# and Kotlin caches, local.properties and __pycache__, but with build/tsbridge/{tsbridge.aar,licenses-go.json} (the
# reproducible AAR the app links: build-aar.sh). android-pin.sh archives it next to the APK; android-smoke rebuilds
# the released APK from it to prove it is the APK's source (lane TESTA).
android_snapshot() {
  local src=$1 dest=$2 f
  [[ -f $src/app/build.gradle.kts && -f $src/build/tsbridge/tsbridge.aar ]] || { echo "android: $src 不是带 tsbridge.aar 的 V/android 源码" >&2; return 1; }
  rm -rf "$dest" && mkdir -p "$dest/build/tsbridge" || return 1
  (cd "$src" && tar --exclude=./build --exclude=./app/build --exclude=./.gradle --exclude=./.kotlin --exclude=./local.properties \
    --exclude=__pycache__ -cf - .) | tar -xf - -C "$dest" || return 1
  for f in tsbridge.aar licenses-go.json; do cp "$src/build/tsbridge/$f" "$dest/build/tsbridge/$f" || return 1; done
}
builder_name() { printf 'pf286-%s-builder\n' "$TAG"; }   # this run's docker-container builder (removed by its step)
# key_id PUBKEY NAME: the envelope key id <name>-<16 hex of sha256(SPKI DER)> (envelope.mjs keyIdFor).
key_id() {
  openssl pkey -pubin -in "$1" -outform DER 2> /dev/null | sha256sum | cut -c1-16 | sed "s/^/$2-/"
}
# write_channel_json OUT CHANNEL PUBKEY ORIGIN...: the host image's channel.json, the new format (CONTRACT §I6.2):
# exactly {channel, origins, root, keyId, publicKeyPem}, one line. root is /channels/<channel>.
write_channel_json() {
  local out=$1 channel=$2 pub=$3
  shift 3
  jq -cn --arg c "$channel" --arg k "$(key_id "$pub" "$channel")" --rawfile p "$pub" '$ARGS.positional as $o |
    {channel: $c, origins: $o, root: ("/channels/" + $c), keyId: $k, publicKeyPem: $p}' --args "$@" > "$out"
}
# oci_digest DIR: the single manifest digest of an OCI layout directory (index.json), empty when there is not exactly one.
oci_digest() { jq -er '.manifests | if length == 1 then .[0].digest else empty end' "$1/index.json" 2> /dev/null; }
# oci_blobs_ok DIR: every blob of the OCI layout is the bytes its name says.
oci_blobs_ok() {
  local f
  for f in "$1"/blobs/sha256/*; do
    [[ $(sha256sum "$f" | cut -d ' ' -f1) == "${f##*/}" ]] || { echo "$f 的字节与文件名不符" >&2; return 1; }
  done
}

# ---------------------------------------------------------------- run context (exported by dev-release.sh)
# SECURITY (true|false; dev-release.sh --security): this release's envelopes mark a security update (IMGUPD).
# FULL_*: the last release that built images (image or full; README 发布状态); app and bundle runs smoke and ship them.
# WANT_COMMIT: dev-release.sh --commit (full sha; empty: whatever HEAD is). LAST_COMMIT: the commit the last release
# shipped (empty for dev.28 and earlier: they shipped a product-tree snapshot, not a commit).
CONTEXT_VARS=(MODE VERSION TAG PFX W L CREATED PUBLISHED DIST_CHANNEL SECURITY WANT_COMMIT
  LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT
  FULL_VERSION FULL_RUN FULL_IMAGE_arm64 FULL_IMAGE_ID_arm64 FULL_IMAGE_amd64 FULL_IMAGE_ID_amd64 FULL_INSTALLER)
need_context() {
  local name
  # From the environment (dev-release.sh exports them); unset means empty.
  : "${MODE:=}" "${VERSION:=}" "${TAG:=}" "${PFX:=}" "${W:=}" "${L:=}" "${CREATED:=}"
  : "${PUBLISHED:=}" "${DIST_CHANNEL:=}" "${SECURITY:=false}" "${WANT_COMMIT:=}"
  : "${LAST_VERSION:=}" "${LAST_MODE:=}" "${LAST_RUN:=}" "${LAST_COMMIT:=}"
  : "${FULL_VERSION:=}" "${FULL_RUN:=}" "${FULL_IMAGE_arm64:=}" "${FULL_IMAGE_ID_arm64:=}" "${FULL_IMAGE_amd64:=}"
  : "${FULL_IMAGE_ID_amd64:=}" "${FULL_INSTALLER:=}"
  for name in "${CONTEXT_VARS[@]}"; do [[ -v $name ]] || die "CONTEXT_VARS 与 need_context 不一致：$name"; done
  for name in MODE VERSION TAG PFX W L; do [[ -n ${!name:-} ]] || die "缺少运行上下文 $name（请用 dev-release.sh 运行）"; done
  P=$W/source/apps   # the frozen commit's product tree (freeze.sh)
}

# ---------------------------------------------------------------- snapshot and Docker helpers
# dev2_takes_bundle APPS: the product tree's Bundle can still go to /bundle/dev2. A dev.22–25 runtime runs a Bundle's
# station/src.ts and `pf supervise` itself; a Bundle of the TS pf (APPS/workstation/bundle/build-station.mjs builds its
# station.mjs; src.ts is a placeholder) would leave those hosts without a station (CONTRACT 附录 D6): freeze dev2 first.
dev2_takes_bundle() {
  [[ -n $DEV2_FROZEN || ! -e $1/workstation/bundle/build-station.mjs ]] ||
    { echo "TS pf 的 Bundle（station.mjs）不能双发 /bundle/$CHANNEL：dev.22–25 的运行时执行 station/src.ts 与 pf supervise（CONTRACT 附录 D6），先冻结 dev2（DEV2_FROZEN）"; return 1; }
}
aihub_digest() { grep " $2/aihub\$" "$1/SHA256SUMS" | cut -d ' ' -f1; }   # aihub_digest ARTIFACT_DIR ARCH: <arch>/aihub's sha256
prune_find_args() {   # the find(1) arguments (run from the snapshot's root) that skip PRUNE_NAMES and PRUNE_PATHS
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
# fingerprint_snapshot SRC OUT_DIR: OUT_DIR/source-files.sha256 (sorted, ./-relative), source-symlinks.txt,
# source-fingerprint.txt (sha256 of the list). Prints the fingerprint.
fingerprint_snapshot() {
  local src=$1 out=$2
  local -a prune
  mapfile -t prune < <(prune_find_args)
  (cd "$src" && find . "${prune[@]}" -o -type l -printf 'symlink %p -> %l\n' | LC_ALL=C sort) > "$out/source-symlinks.txt"
  (cd "$src" && find . "${prune[@]}" -o -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) > "$out/source-files.sha256"
  sha256sum "$out/source-files.sha256" | cut -d ' ' -f1 > "$out/source-fingerprint.txt"
  cat "$out/source-fingerprint.txt"
}
# assert_snapshot W: W/source still has the fingerprint recorded at the freeze (tests and builds left it unchanged).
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
# ---------------------------------------------------------------- the release commit (plan-repo §3 10, §4)
# release_head: the full sha of REPO's HEAD.
release_head() {
  git -C "$REPO" rev-parse --verify --quiet 'HEAD^{commit}' || { echo "$REPO 不是 git checkout（或还没有提交）" >&2; return 1; }
}
# checkout_clean: REPO has no change and no untracked file (ignored ones aside: node_modules, build outputs), so the
# commit is what the operator sees and the kit that runs is the kit of that commit; prints what is in the way.
checkout_clean() {
  local dirty
  dirty=$(git -C "$REPO" status --porcelain 2>&1) || { echo "git status 失败：$dirty"; return 1; }
  [[ -z $dirty ]] && return 0
  echo "工作树不干净：$(wc -l <<< "$dirty") 处改动或未跟踪文件（$(head -n 3 <<< "$dirty" | tr '\n' ' ')…）"
  return 1
}
# checkout_detached: HEAD is detached: a release runs in its own release worktree, detached at the commit it ships
# (README: 发布 worktree), never on a branch someone may commit to mid-release.
checkout_detached() {
  local branch
  branch=$(git -C "$REPO" symbolic-ref -q --short HEAD) || return 0
  echo "HEAD 在分支 $branch 上：发布只在专用的 detached 发布 worktree 里跑（README：发布 worktree）"
  return 1
}
# head_is WANT: HEAD is WANT (a full sha, dev-release.sh --commit; empty: any HEAD).
head_is() {
  local head
  [[ -n ${1:-} ]] || return 0
  head=$(release_head) || return 1
  [[ $head == "$1" ]] || { echo "HEAD 是 $head，不是 --commit 给的 $1"; return 1; }
}
# source_commit: the commit this run froze (W/source-commit.txt, written by freeze).
source_commit() {
  local c
  c=$(head -n 1 "$W/source-commit.txt" 2> /dev/null)
  [[ $c =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || { echo "没有冻结的提交（$W/source-commit.txt；先跑 freeze）" >&2; return 1; }
  printf '%s\n' "$c"
}
# resume_source_ok FROZEN HEAD: a resume past the freeze may run on HEAD when it is the frozen commit, or when every
# change since is the kit's own (tools/release/**: R fixed mid-release, committed, the release worktree moved to the fix;
# plan-repo §3 10); otherwise the release starts over from the freeze. Prints why not.
resume_source_ok() {
  local frozen=$1 head=$2 outside
  [[ $frozen == "$head" ]] && return 0
  git -C "$REPO" cat-file -e "$frozen^{commit}" 2> /dev/null || { echo "本 checkout 里没有冻结的提交 $frozen"; return 1; }
  outside=$(git -C "$REPO" diff --name-only "$frozen" "$head" -- . ':(exclude)tools/release') || { echo 'git diff 失败'; return 1; }
  [[ -z $outside ]] && return 0
  echo "HEAD $head 与冻结的 $frozen 之间改了 tools/release/ 以外的 $(wc -l <<< "$outside") 个文件（$(head -n 3 <<< "$outside" | tr '\n' ' ')…）"
  return 1
}
# snapshot_deps SRC LOG_PREFIX: a snapshot's locked dependencies, installed as every lane installs them: npm ci at its
# root (the workspaces' single lockfile) without install scripts (they would build ssh2's and cpu-features' Linux .node
# files, which electron-vite then bundles into out/: test:desktop refuses any .node, a Mac package must not carry them;
# dev.22 handoff §5.8); the client's node_modules/electron (client/test/desktop-smoke.mjs starts
# ./node_modules/electron/dist/electron from client/, and the workspaces install hoists electron to SRC/node_modules:
# a link to it); then the Electron binary (test:desktop, package:mac). Dry-run aware: the deps step, precheck --gates.
snapshot_deps() {
  local src=$1 log=$2 client=$1/apps/client
  run_in "$src" "$log-npm-ci.log" flock "$HEAVY_LOCK" npm ci --include=dev --ignore-scripts --no-audit --no-fund || return 1
  if dry || [[ ! -e $client/node_modules/electron ]]; then
    run mkdir -p "$client/node_modules" || return 1
    run ln -s ../../../node_modules/electron "$client/node_modules/electron" || return 1
  fi
  if dry || [[ ! -x $client/node_modules/electron/dist/electron ]]; then
    run_in "$client" "$log-electron-install.log" node node_modules/electron/install.js || return 1
  fi
}
# page_text_scan WEB: the built page WEB (build:web's output, a Bundle's web/) carries none of PAGE_FORBIDDEN in its
# assets' JavaScript. Prints every hit (text and files) and fails; fails too when WEB/assets cannot be read.
page_text_scan() {
  local web=$1 text hits rc bad=0
  [[ -d $web/assets ]] || { echo "没有 $web/assets（页面没构建？）"; return 1; }
  for text in "${PAGE_FORBIDDEN[@]}"; do
    # grep exits 1 for no match; 2 (a read error, a wrong option) fails the scan.
    hits=$(grep -rlF --include='*.js' -- "$text" "$web/assets")
    rc=$?
    if (( rc == 0 )); then echo "页面 JS 含「$text」：$(tr '\n' ' ' <<< "$hits")"; bad=1
    elif (( rc != 1 )); then echo "页面 JS 扫描失败（grep 退出码 $rc）"; return 1; fi
  done
  return "$bad"
}
# exporter_registered MIGRATE LAST_RUN: a kit users took from the last release still imports (MIG-IMP): the last
# release's export-v02.mjs (as LAST_RUN's snapshot list recorded it) is MIGRATE/export-v02.mjs or one of
# MIGRATE/import-v02.mjs's KNOWN_EXPORTER_SHAS. Nothing to compare without a last release.
exporter_registered() {
  local migrate=$1 last_run=$2 last now
  [[ -n $last_run && -f $last_run/source-files.sha256 ]] || { echo '没有上次发布的快照清单可比'; return 0; }
  last=$(awk '$2 ~ /(^|\/)workstation\/migrate-v02\/export-v02\.mjs$/ { print $1 }' "$last_run/source-files.sha256")
  now=$(sha256sum "$migrate/export-v02.mjs" | cut -d ' ' -f1) || return 1
  if [[ -n $last && $last != "$now" ]] && ! grep -qF "'$last'" "$migrate/import-v02.mjs"; then
    echo "export-v02.mjs 改了：上次发布的 $last（$last_run）要追加进 import-v02.mjs 的 KNOWN_EXPORTER_SHAS"
    return 1
  fi
  echo "export-v02.mjs：上次 ${last:-（没有）}，本次 $now（相同或已登记）"
}
# ---------------------------------------------------------------- the integration gate record (owner 12-04)
# gate_fingerprint COMMIT SRC: what a gate result holds for, one "key<TAB>value" line each: the commit, the root
# lockfile, Node, npm, Go, Playwright (the installed playwright-core and the browsers under PLAYWRIGHT_BROWSERS_PATH).
# SRC is the installed snapshot's root. precheck.sh --gates records it; the verify step computes its own.
gate_fingerprint() {
  local commit=$1 src=$2 lock pw browsers
  lock=$(sha256sum "$src/package-lock.json" 2> /dev/null | cut -d ' ' -f1)
  pw=$(jq -r .version "$src/node_modules/playwright-core/package.json" 2> /dev/null)
  browsers=$(find "$PLAYWRIGHT_BROWSERS_PATH" -mindepth 1 -maxdepth 1 -printf '%f\n' 2> /dev/null | LC_ALL=C sort | paste -sd, -)
  printf 'commit\t%s\n' "$commit"
  printf 'lock\t%s\n' "${lock:--}"
  printf 'node\t%s\n' "$(node --version 2> /dev/null || echo -)"
  printf 'npm\t%s\n' "$(npm --version 2> /dev/null || echo -)"
  printf 'go\t%s\n' "$(go version 2> /dev/null || echo -)"
  printf 'playwright\t%s %s\n' "${pw:--}" "${browsers:--}"
}
# gate_record_write RECORD FINGERPRINT_FILE CODES WORK: RECORD, written whole (tmp + rename): the fingerprint lines,
# recorded <UTC>, work <WORK>, then "item<TAB>name<TAB>rc<TAB>log" per line of CODES (exit-codes.tsv).
gate_record_write() {
  local rec=$1 tmp
  mkdir -p "$(dirname -- "$rec")" || return 1
  tmp=$(dirname -- "$rec")/.$(basename -- "$rec").tmp
  { cat "$2"; printf 'recorded\t%s\nwork\t%s\n' "$(utc)" "$4"
    awk -F '\t' '{ printf "item\t%s\t%s\t%s\n", $1, $2, $5 }' "$3"; } > "$tmp" && mv -f "$tmp" "$rec"
}
# gate_record_reusable RECORD FINGERPRINT: RECORD holds exactly FINGERPRINT (gate_fingerprint's text) and every
# VERIFY_ITEMS check once, each with exit code 0. Prints why not.
gate_record_reusable() {
  local rec=$1 fp=$2 name rc have
  [[ -f $rec ]] || { echo "没有门禁记录 $rec"; return 1; }
  have=$(grep -vE '^(#|item	|recorded	|work	)' "$rec")
  if [[ $have != "$fp" ]]; then
    echo "指纹不同：$(diff <(printf '%s\n' "$have") <(printf '%s\n' "$fp") | grep '^[<>]' | sed 's/^</记录/; s/^>/本次/' | tr '\t\n' ' ;')"
    return 1
  fi
  [[ $(grep -c '^item	' "$rec") == "${#VERIFY_ITEMS[@]}" ]] || { echo "记录的子项数不是 ${#VERIFY_ITEMS[@]}"; return 1; }
  for name in "${VERIFY_ITEMS[@]}"; do
    rc=$(awk -F '\t' -v s="$name" '$1 == "item" && $2 == s { n++; rc = $3 } END { if (n == 1) print rc }' "$rec")
    [[ $rc == 0 ]] || { echo "记录里 $name 的退出码是 ${rc:-缺或重复}"; return 1; }
  done
}

# cleanup_prefix PREFIX: remove the containers, volumes and networks whose names start with PREFIX (this run's,
# pf286-devN-...). Nothing else: other names, and the channel server pf286-dev-bundle-http, are never touched.
cleanup_prefix() {
  local prefix=$1 item
  [[ $prefix =~ ^pf286-dev[0-9]+- ]] || die "拒绝清理前缀 $prefix"
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* && $item != "$BUNDLE_HTTP" ]]; then docker rm -fv "$item" > /dev/null; fi
  done < <(docker ps -a --format '{{.Names}}')
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* ]]; then docker volume rm "$item" > /dev/null; fi
  done < <(docker volume ls -q)
  while IFS= read -r item; do
    if [[ -n $item && $item == "$prefix"* ]]; then docker network rm "$item" > /dev/null; fi
  done < <(docker network ls --format '{{.Name}}')
}
docker_inventory() {   # docker_inventory OUT_PREFIX: OUT_PREFIX-{containers,volumes,networks,images,started}.txt
  docker ps -a --format '{{.Names}}' | LC_ALL=C sort > "$1-containers.txt"
  docker volume ls -q | LC_ALL=C sort > "$1-volumes.txt"
  docker network ls --format '{{.Name}}' | LC_ALL=C sort > "$1-networks.txt"
  docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' | LC_ALL=C sort > "$1-images.txt"
  # Running containers with their start time: a restart of an in-use container shows as a changed StartedAt.
  local id
  : > "$1-started.txt"
  for id in $(docker ps -q); do
    docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}}' "$id" >> "$1-started.txt"
  done
  LC_ALL=C sort -o "$1-started.txt" "$1-started.txt"
}
