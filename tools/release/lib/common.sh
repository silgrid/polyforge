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
# The kit prints and matches UTF-8 text (step notes, dry-run commands with their Chinese words): a machine that sets no
# locale (a polyforge host container has no LANG) would print it escaped. Character handling only: collation stays each
# command's own (LC_ALL=C sort where an order matters), and a caller's LC_ALL still wins.
export LC_CTYPE=C.UTF-8
LIB=$KIT/lib
# shellcheck source=config.sh
. "$LIB/config.sh"
release_config_load || exit 1
SCRATCH=$PF_RELEASE_SCRATCH                      # sessions/ (run dirs W) and raw/ (logs L) under it
CH=$PF_RELEASE_DATA_DIR                          # local release data: artifacts/, deps/, gate-records/
KEY=$PF_RELEASE_SIGNING_KEY                      # signing key: only ever stdin (sign_bundle, sign_channel, scan_with_key)
PUBKEY=$PF_RELEASE_PUBLIC_KEY
# A release ships one commit: the HEAD of the checkout this kit lives in (its tools/release/; plan-repo §3 10, §4).
# The source, pf (and the AIHub inside it) and the page all come from that commit; dev-release.sh runs in a dedicated,
# clean, detached release worktree (README: 发布 worktree). The freeze archives the commit into W/source.
REPO=$(cd -- "$KIT/../.." && pwd -P)              # the checkout: its HEAD is what a release ships (read only)
APPS=$REPO/apps                                  # its product tree: the self-tests, preflight and precheck read it
# P, the frozen snapshot's product tree ($W/source/apps), is set by need_context: every release step reads only that.
STATE_DIR=${RELEASE_STATE_DIR:-$PF_RELEASE_STATE_DIR}   # last-release.env, last-full.env, releases.tsv, scan-cache/
SESSIONS=${RELEASE_SESSIONS:-$SCRATCH/sessions}   # run dirs W (tests point both elsewhere)
RAW=${RELEASE_RAW:-$SCRATCH/raw}                 # run logs L
LINE=0.3.0                                       # the 286 namespace (image tags 286-devN, 286-rcN) covers this version line only
# The old /bundle/dev and /bundle/dev2 channel is retired (polyforge#337): no step reads, checks or writes it; a release
# goes to the distribution channel only (DL_ORIGIN, the VM, the mirror).
# The last dev.22–25 image, as the dev.25 run recorded it: the start of smoke-local's and drill's legacy-adopt (a
# dev.22–25 volume taken over by this release's image through the local test channel).
LEGACY_VERSION=0.3.0-dev.25
LEGACY_IMAGE_amd64=polyforge-workstation-kiri:286-dev25-amd64
LEGACY_IMAGE_arm64=polyforge-workstation-kiri:286-dev25-arm64
# The M image (dev.26: stage 0 version 1 with its seed, level 1), as the dev.26 run recorded it: smoke-bundle upgrades a
# host of it to this release's real envelope through a local copy of the distribution channel (SEEDLESS). Delete when
# no M host is left (the owner says so).
M_VERSION=0.3.0-dev.26
M_IMAGE_amd64=polyforge-workstation-kiri:286-dev26-amd64
M_IMAGE_ID_amd64=sha256:3a13413d188b3905645572ac3ec35ece1307ece3bf35027e8efa37ed284aaabe
# migrate-e2e's external mode: the team AIHub a v0.2.4 workstation prepares its data against. It must be the last AIHub
# v0.2.4 still works with (later stores file new work items as draft, which v0.2.4 has no word for), not the previous
# release: pinned by ID, never pulled; RELEASE_MIGE_TEAM_HUB_IMAGE and RELEASE_MIGE_TEAM_HUB_IMAGE_ID swap it.
MIGE_TEAM_HUB_IMAGE=${RELEASE_MIGE_TEAM_HUB_IMAGE:-ghcr.io/silgrid/polyforge-aihub:v0.3.0-rc.1}
MIGE_TEAM_HUB_IMAGE_ID=${RELEASE_MIGE_TEAM_HUB_IMAGE_ID:-sha256:1fdc7f86c763001e44f0e824a9b063f117cf46bd8c0f78667c985490bd844a79}
BUNDLE_HTTP=pf286-dev-bundle-http                # the retired old channel's server: cleanup_prefix never removes it, should it still run
# Caddy for the Linux HTTPS front: pinned by image ID and source digest (plan-v2 §4.2 installer.caddy), shipped as a
# zstd docker save under deps/amd64/ and kept for good in ARTIFACTS/caddy (one file, its name never takes other bytes).
CADDY_IMAGE=caddy:2.10.2-alpine
CADDY_SOURCE=docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
CADDY_IMAGE_ID=sha256:aac61abc4024c323602ccb9ee38bd68b147601f518626b2a055e06944e01c510
KIRI_REPO=polyforge-workstation-kiri             # local tags of the host images: KIRI_REPO:286-devN-<arch> (286-rcN-<arch>)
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
BASE_LEVEL=4                                     # the level of B (O4: M = 1; dev.27 = 2, apt security refresh; dev.29 = 3, curl + govulncheck; dev.31 = 4, build-essential)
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
# reuses a check of a record whose fingerprint (root lockfile, Node, npm, Go, Playwright, the environment) is its own,
# where it ended 0 and none of its inputs changed since (lib/verify-items.sh verify_plan), else it runs it.
GATE_RECORDS=${RELEASE_GATE_RECORDS:-$CH/gate-records}
# VERIFY_ITEMS, the checks' commands and inputs: lib/verify-items.sh (it needs no release config: lib/item-hits.sh
# sources it alone)
# shellcheck source=verify-items.sh
. "$LIB/verify-items.sh"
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
# The lanes step: the public AIHub it publishes the official lanes to, and the file holding the admin api key it
# publishes with (lib/lanes.mjs reads it; never printed, never on a command line).
LANES_HUB=${PF_RELEASE_AIHUB_ORIGIN:-}
LANES_KEY_FILE=${PF_RELEASE_AIHUB_ADMIN_KEY:-}
# The schedules that come with a lane and go to the market with it; every other official schedule keeps the host
# running, ships with the host and stays out of the market. Each must be a workflows/_schedules/ entry (run-tests.sh).
LANES_MARKET_SCHEDULES=(integrate-trigger l3-rehearsal release-gate release-ticket)
PF_CHANNEL=$VM_KIT/files/pf-channel             # the same program runs on the VM, the mirror and the rehearsal
STAGE_MJS=$VM_KIT/lib/stage.mjs
# The channel steps publish DIST_CHANNEL (no default: dev-release.sh --channel or the caller names it), signed with
# DIST_KEY under key name DIST_KEY_NAME and checked with DIST_PUBKEY. dev/stable use the bundle key; test a throwaway.
DIST_CHANNEL=${DIST_CHANNEL:-}
DIST_KEY=${DIST_KEY:-$KEY}
DIST_PUBKEY=${DIST_PUBKEY:-$PUBKEY}
DIST_KEY_NAME=${DIST_KEY_NAME:-$DIST_CHANNEL}
# A rehearsal (dev-release.sh --rehearsal, REHEARSAL=1) signs with the run's own throwaway key: rehearsal_context at the
# end of this file.
REHEARSAL=${REHEARSAL:-0}
DIST_MAX_DISK_PCT=${DIST_MAX_DISK_PCT:-85}       # publish-vm refuses a VM disk fuller than this

# ---------------------------------------------------------------- messages
die() { printf '错误：%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# ---------------------------------------------------------------- the step plan
# Every check that can fail a release runs before publish-vm: the smokes take this release's signed Bundle from a local
# copy of the channel, so a failed smoke stops the run with the VM and the mirror untouched.
# site: only the home page (SITEONLY): stage --site-only builds it from the channel's live envelopes, then the same
# rehearse and publish-vm; no build, no signing, no envelope, no index, no handoff state.
# Release types (SEEDLESS, owner 12-03): images carry no Bundle, so the three artefacts go out on their own rhythm:
#   bundle  frequent: the signed Bundles only. Smoked against the images hosts run: smoke-bundle (the M image and the
#           last seedless image take this release's real envelope from a local copy of the channel). Never publishes a
#           client app or an APK.
#   app     the Mac app (on the last image release's image) and the Android APK, each behind its gate (mac's checks,
#           android-smoke, knob-audit). No Bundle, no image.
#   image   rare (level bump, stage 0 fix, security): B, both host images, Caddy, the installer, the Mac app with the new
#           image; every image smoke. The Bundle is packaged as the smokes' input (signed, never staged).
#   full    image + bundle + app at once (dev.27, the first seedless release).
# lanes (bundle, full) publishes the Bundle's official lanes to the public AIHub: after rehearse, because the public
# AIHub is upgraded to this release in between (server before client: --until rehearse, deploy, --resume lanes), and
# before publish-vm, so no host gets a Bundle whose official versions the market lacks.
plan_for() {   # plan_for MODE: the steps in order
  case $1 in
    site) echo stage rehearse publish-vm ;;
    bundle) echo preflight baseline freeze deps verify pf aihub package bundle-check migrate-e2e smoke-bundle knob-audit stage \
                 gates rehearse lanes publish-vm prune-vm docker-restore secret-scan handoff ;;
    app) echo preflight baseline freeze deps verify mac android-smoke knob-audit stage gates rehearse publish-vm prune-vm \
              docker-restore secret-scan handoff ;;
    image) echo preflight baseline freeze deps verify verify-installer pf package bundle-check migrate-e2e base images caddy installer \
                mac smoke-local ssh-e2e drill smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm \
                docker-restore secret-scan handoff ;;
    full) echo preflight baseline freeze deps verify verify-installer pf aihub package bundle-check migrate-e2e base images caddy \
               installer mac smoke-local ssh-e2e drill smoke-bundle android-smoke knob-audit stage \
               gates rehearse lanes publish-vm prune-vm docker-restore secret-scan handoff ;;
    *) return 1 ;;
  esac
}
# stage_kinds MODE: the channel items a release type stages (stage.sh): bundle-envelope, aihub (the shared AIHub's
# image archive and deploy package per arch, polyforge#302: with every Bundle, server before client), image (base,
# deps, installer, key), mac (mac-app), android (android-apk, when this version has a pinned APK).
stage_kinds() {
  case $1 in
    bundle) echo bundle-envelope aihub ;;
    app) echo mac android ;;
    image) echo image mac ;;
    full) echo bundle-envelope aihub image mac android ;;
    *) return 1 ;;
  esac
}
stages_kind() { [[ " $(stage_kinds "$1") " == *" $2 "* ]]; }   # stages_kind MODE KIND
builds_images() { [[ $1 == image || $1 == full ]]; }              # B, host images, Caddy, installer: last-full.env
in_plan() { [[ " $(plan_for "$1") " == *" $2 "* ]]; }              # in_plan MODE STEP
# rehearsal_plan MODE: a rehearsal's steps: MODE's plan through rehearse (nothing reaches the VM), then Docker back to
# the baseline and the run's logs scanned. Never handoff: a rehearsal is no release and leaves the release state alone.
rehearsal_plan() {
  local s out=()
  for s in $(plan_for "$1"); do out+=("$s"); [[ $s != rehearse ]] || break; done
  [[ ${out[*]: -1} == rehearse ]] || return 1
  echo "${out[*]} docker-restore secret-scan"
}
# builds_with_qemu MODE: the plan builds with buildx and runs arm64 containers under QEMU (images, or the aihub step):
# preflight checks docker buildx and the arm64 run probe for it.
builds_with_qemu() { builds_images "$1" || in_plan "$1" aihub; }
# live_mac_base ROOT CHANNEL: the arm64 host image an app run's Mac app pairs with (MACSPLIT: the image is the channel's
# base/arm64, which the app downloads): the live base/arm64 pointer of a pf-channel root (the mirror), verified with
# PUBKEY (key id DEV_KEY_ID, channel, kind base, platform linux/arm64); prints {version, level, imageId, stage0}
# (stage0 absent = 1) as one JSON line, the shape of W/mac-base.json. Callers: the mac step (app) and preflight (app,
# with P = the checkout's apps/).
live_mac_base() {
  local pointer=$1/dl/channels/$2/base/arm64/manifest.json payload
  [[ -f $pointer ]] || { echo "$pointer 不存在：频道 $2 还没有 arm64 base（先发一次 image 或 full）" >&2; return 1; }
  payload=$(node "$P/workstation/channel/envelope.mjs" verify --public-key "$PUBKEY" --key-id "$DEV_KEY_ID" --channel "$2" \
    --kind base "$pointer") || { echo "$pointer 验签失败" >&2; return 1; }
  jq -ce 'select(.platform == "linux/arm64" and (.level | type == "number") and (.imageId | type == "string"))
    | {version, level, imageId, stage0: (.stage0 // 1)}' <<< "$payload" || { echo "$pointer 不是 linux/arm64 的 base" >&2; return 1; }
}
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
    *) printf '%s.sh\n' "$1" ;;
  esac
}
step_title() {   # step_title STEP [MODE]
  [[ ${2:-} != site || $1 != stage ]] || { echo '只发主页：用镜像目录里线上签好的 mac/android 信封 build 主页，与线上逐个比较，只上传变了的 site/ 文件（不签名、不读私钥）'; return 0; }
  case $1 in
    preflight) echo "前置检查：发布 worktree（干净、detached、HEAD = --commit）、工具、密钥权限与 key id、频道镜像目录与 VM、caddy 钉值、上次发布状态" ;;
    baseline) echo '记录 Docker 基线（容器、卷、网络、镜像、在用容器启动时间）' ;;
    freeze) echo '冻结发布提交：git archive HEAD（整仓）→ W/source，记 W/source-commit.txt，算指纹，git diff --name-status 对比上次发布的提交' ;;
    deps) echo '快照依赖：仓库根 npm ci（workspaces 的唯一锁文件，不跑安装脚本）+ Electron 二进制' ;;
    verify) echo '核心全量 14 项（typecheck、unit、browser、e2e:workstation、desktop、local、service、kiri/bundle/boot/launcher/channel/migrate/site 测试；INTEG 门禁记录指纹一致且全 0 则复用）+ build:web' ;;
    verify-installer) echo '安装器测试 WORKSTATION_TEST_REAL_COMPOSE=1' ;;
    pf) echo 'pf 制品：TS pf（快照的 build.mjs，两架构同一份字节）与每架构的 AIHub（W/source.tar 的 make dev-build），workflows、skills/polyforge 与 skills/output-format 取自同一提交' ;;
    aihub) echo '共享 AIHub 的频道文件（两个架构，polyforge#302）：pf 的 aihub + 快照的 deploy/Dockerfile 经 BuildKit 构建（载入并在同一次构建里导出存档），核对 index.json、镜像 ID、/aihub 的 sha256、--version、HTTP 应答；zstd 存档与部署包（deploy.sh、sql、compose 示例）' ;;
    package) echo "package.mjs：每架构 4 个组件 + 签名 Bundle 信封（requires.base $BUNDLE_REQUIRES_BASE、stage0 $STAGE0、security；私钥只走 stdin）" ;;
    bundle-check) echo 'Bundle 核对：信封验签、组件 sha/size/tree、pf、station（含 launcher、迁移工具）与快照逐字节、web、禁用文案、导出脚本登记' ;;
    migrate-e2e) echo 'v0.2 → v0.3 迁移端到端：v0.2.4 工作站（内置、外部 AIHub）导出 → 本版本主机「数据迁移」经 SSH 从旧容器取包 → 导入 → 续聊、文件、recall、续跑 → 撤销 → 重导；v0.3 → v0.3；两台容器「机器」之间的传输（续传、断网、取消、拒钥、IPv6、同机直写与命名卷退回）；面板四步的浏览器 e2e（真 station）' ;;
    base) echo "基础镜像 B（level $BASE_LEVEL）：已存档就核对复用，没有才构建（ARTIFACTS/base/L$BASE_LEVEL/<arch>/oci）" ;;
    images) echo '无种子主机镜像（两个架构）：FROM B + stage 0（stage0 2），门禁 test-in-image.sh --host（真 dev key，8 道含本地测试频道首启），Env 对比，amd64 导出 zstd' ;;
    caddy) echo 'Caddy 镜像：zstd docker save 存档（不可变），核对镜像 ID 与来源 digest' ;;
    installer) echo 'Linux 主机安装包：package-installer.sh --base --caddy --caddy-source --channel' ;;
    mac) echo 'Mac 包（不带主机镜像：首次启动从频道下载 base/arm64，再联网下载 Bundle）：配对的 arm64 base 在 image/full 是本次 images 的导出，在 app 是频道上线的 base/arm64（验签）；package:mac、verify-mac、test:desktop、交付目录' ;;
    smoke-local) echo 'smoke-local：安装包里的 http/https/http-remote、aihub（本地频道装本版本 Bundle）、upgrade、rollback-broken、legacy-adopt（dev.25 起点）、revert，对外访问 e2e（amd64，本地测试频道）' ;;
    ssh-e2e) echo 'SSH e2e：DinD 真装主机（本次安装器与镜像，本地频道装本版本 Bundle）与自动安装 Docker' ;;
    drill) echo 'arm64 演练（QEMU）：dev.25 镜像的卷被本版本镜像接管（从本地测试频道取 Bundle），离线 revert 后 dev.25 镜像照常启动' ;;
    smoke-bundle) echo "Bundle 冒烟：本次真实签名信封放进本地频道副本；M 镜像（$M_VERSION）主机在线升级到本版本，现有无种子镜像空卷首启直接装本版本（amd64）" ;;
    stage) echo '分发频道：items.json → 签信封（私钥只走 stdin）→ 用签好的 mac 信封 build 主页 → 一次上传（PROMOTE.json + 文件）' ;;
    gates) echo "安全门（上传的字节）：密钥扫描（签名私钥只走 stdin、嵌套压缩包、按 sha256 缓存）、信任链与信封、knob-audit、APK、vm-check（只读）、无种子镜像（stage0 $STAGE0）" ;;
    rehearse) echo '分发频道：在镜像目录的一次性副本上用同一个 pf-channel 完整 promote、验签、修剪 dry-run、回退演练' ;;
    lanes) echo '官方车道进公开 AIHub：Bundle 的 workflows/_official.json 点名的车道与定时任务，注册表最新版本哈希相同就跳过、名字没有就发 v1、不同就带 --base 发下一版（admin 密钥，可重跑；市场没开、密钥不是 admin 等先停，什么都不写；前提：公开 AIHub 已升到本版本）' ;;
    publish-vm) echo '分发频道：VM 快照 → rsync 到 incoming → promote → 公网 HTTPS 后检查（含 latest 别名 302，失败即 revert，exit 10）→ 镜像目录同步' ;;
    prune-vm) echo '分发频道：VM 与镜像目录 dry-run 删除清单一致、与独立算出的保留集合不相交，再按清单 sha256 确认修剪' ;;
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
  case $1 in migrate-e2e|smoke-local|ssh-e2e|drill|smoke-bundle|android-smoke) return 0 ;; *) return 1 ;; esac
}
# lanes_config_ok: the lanes step's settings: the public AIHub's origin and a regular admin key file only its owner may
# read (its mode only: the key is read by lib/lanes.mjs, never here).
lanes_config_ok() {
  [[ -n $LANES_HUB ]] || { echo "发布配置缺 PF_RELEASE_AIHUB_ORIGIN（公开 AIHub 的地址）"; return 1; }
  [[ -n $LANES_KEY_FILE ]] || { echo "发布配置缺 PF_RELEASE_AIHUB_ADMIN_KEY（admin api key 所在文件的路径）"; return 1; }
  [[ -f $LANES_KEY_FILE && ! -L $LANES_KEY_FILE && $(stat -c %a "$LANES_KEY_FILE") == [46]00 ]] ||
    { echo "$LANES_KEY_FILE 必须是 0600 或 0400 的普通文件"; return 1; }
}
# live_official ROOT CHANNEL ARCH OUT: the official lane set (workflows/_official.json) of the channel's live Bundle for
# ARCH, written to OUT; nothing written when the channel has no live Bundle or its Bundle carries no set (an earlier
# release). A live Bundle that does not verify fails. package passes OUT on as --official-history.
live_official() {
  local root=$1 ch=$2 arch=$3 out=$4 zip rc=0
  rm -f "$out"
  [[ -f $root/dl/channels/$ch/bundle/$arch/manifest.json ]] || return 0
  zip=$(bundle_component "$root" "$ch" "$arch" workflows) || return 1
  unzip -p "$zip" workflows/_official.json > "$out.tmp" 2> /dev/null || rc=$?
  if (( rc == 11 )); then rm -f "$out.tmp"; return 0; fi   # unzip: no such member
  (( rc == 0 )) || { rm -f "$out.tmp"; echo "读不出 $zip 的 workflows/_official.json（unzip $rc）" >&2; return 1; }
  mv "$out.tmp" "$out"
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
    lanes) echo 900 300 ;;
    drill|mac|aihub) echo 2400 900 ;;
    deps|verify-installer|pf|ssh-e2e) echo 1800 600 ;;
    smoke-bundle|android-smoke|secret-scan) echo 1200 600 ;;
    preflight|freeze|package|bundle-check|caddy|installer|knob-audit|stage|rehearse|prune-vm|docker-restore) echo 900 300 ;;
    baseline|handoff) echo 300 120 ;;
    *) return 1 ;;
  esac
}

# aihub_kit SRC OUT EPOCH VERSIONS: the shared AIHub's deploy package (polyforge#302) from the source tree SRC (the frozen commit,
# W/source) → OUT: deploy.sh (SRC/.polyforge/deploy.sh, mode 755), sql/<version>/ (SRC/deploy/sql's version
# directories, which deploy.sh's on-server mode applies; embed.go stays out; sealed by sql/SHA256SUMS, one line per
# file, which deploy.sh checks), docker-compose.yml (the production shape, for reference) and released-versions (the
# file VERSIONS: the versions a server may run, released_versions). A gzip'd tar of sorted names, owner 0, every mtime
# EPOCH and no gzip time: one snapshot and one VERSIONS, one set of bytes.
aihub_kit() {
  local src=$1 out=$2 epoch=$3 versions=$4 tmp d rc
  [[ -f $versions ]] || { echo "aihub_kit：没有版本清单 $versions" >&2; return 1; }
  if [[ ! -f $src/.polyforge/deploy.sh || ! -d $src/deploy/sql || ! -f $src/deploy/docker-compose.yml ]]; then
    echo "aihub_kit：$src 缺 .polyforge/deploy.sh、deploy/sql 或 deploy/docker-compose.yml" >&2
    return 1
  fi
  aihub_deploy_ready "$src/.polyforge/deploy.sh" || return 1
  tmp=$(mktemp -d) || return 1
  mkdir "$tmp/kit" "$tmp/kit/sql" && cp "$src/.polyforge/deploy.sh" "$tmp/kit/deploy.sh" &&
    cp "$src/deploy/docker-compose.yml" "$tmp/kit/docker-compose.yml" || { rm -rf "$tmp"; return 1; }
  for d in "$src"/deploy/sql/v*/; do
    [[ -d $d ]] || continue
    cp -R "$d" "$tmp/kit/sql/" || { rm -rf "$tmp"; return 1; }
  done
  # sql/SHA256SUMS seals the SQL tree (deploy.sh --on-server checks every file and refuses one it does not name);
  # released-versions: the versions a server may run (a running pre-release that is not one is refused there)
  (cd "$tmp/kit/sql" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -r sha256sum) > "$tmp/SHA256SUMS" &&
    mv "$tmp/SHA256SUMS" "$tmp/kit/sql/SHA256SUMS" && cp "$versions" "$tmp/kit/released-versions" || { rm -rf "$tmp"; return 1; }
  chmod -R u=rwX,go=rX "$tmp/kit" && chmod 755 "$tmp/kit/deploy.sh" &&
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$tmp/kit" -cf "$tmp/kit.tar" . &&
    gzip -n -9 -c "$tmp/kit.tar" > "$out"
  rc=$?
  rm -rf "$tmp"
  return "$rc"
}
# shipped_revs: the revisions whose deploy/sql a shared AIHub may run: every v* tag of REPO (the GHCR releases and
# the tagged ones), and the commit of every release this kit recorded (STATE_DIR/releases.tsv, column 6: a Bundle
# channel release has no tag). released_versions: their versions (v-prefixed), sorted, each once.
shipped_revs() {
  git -C "$REPO" tag -l 'v[0-9]*'
  [[ ! -f ${STATE_DIR:-}/releases.tsv ]] || awk -F '\t' 'NF >= 6 && $6 ~ /^[0-9a-f]{40}$/ { print $6 }' "$STATE_DIR/releases.tsv"
}
released_versions() {
  {
    git -C "$REPO" tag -l 'v[0-9]*'
    [[ ! -f ${STATE_DIR:-}/releases.tsv ]] || awk -F '\t' '$1 ~ /^[0-9]+\.[0-9]+\.[0-9]+/ { print "v" $1 }' "$STATE_DIR/releases.tsv"
  } | LC_ALL=C sort -u
}
# sql_frozen REPO COMMIT REV...: the frozen rule (AGENTS.md "Release and deploy"; polyforge#301, #302) at release
# time: every deploy/sql/<v> of COMMIT's tree that a shipped revision REV also carries must be REV's, byte for byte
# (the same git tree) - the retired internal v2.x line (v2.4.0 ... v2.20.x) excepted, as deploy.sh excepts it. A
# server that took the old upgrade.sql reads an edited one as applied (its probe is structural) and never runs the
# change; deploy.sh --on-server has no git to compare, so this check, when the package is cut, is the one there.
# Prints each dir that differs (and the revision), fails when any does or a revision cannot be read.
sql_frozen() {
  local repo=$1 c=$2 v want rev got bad=0 dirs
  shift 2
  git -C "$repo" rev-parse -q --verify "$c^{commit}" > /dev/null || { echo "读不到提交 $c"; return 1; }
  dirs=$(git -C "$repo" ls-tree --name-only "$c:deploy/sql" 2> /dev/null) || dirs=""
  for rev in "$@"; do
    git -C "$repo" rev-parse -q --verify "$rev^{commit}" > /dev/null || { echo "读不到已发版本 $rev（不能比对它发出的 deploy/sql）"; bad=1; continue; }
    for v in $dirs; do
      [[ $v =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && ! $v =~ ^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$ ]] || continue
      got=$(git -C "$repo" rev-parse -q --verify "$rev:deploy/sql/$v" 2> /dev/null) || continue
      want=$(git -C "$repo" rev-parse "$c:deploy/sql/$v") || return 1
      [[ $got == "$want" ]] || { echo "deploy/sql/$v 已由 $rev 发出，本次提交里的不同（已发出的目录冻结：改动写成新的版本目录）"; bad=1; }
    done
  done
  return "$bad"
}
# fragments_assembled REPO COMMIT: no fragment COMMIT's tree carries waits to be assembled (.polyforge/fragments.conf,
# docs/contributing.md "Upgrade notes: fragments"): a release ships each fragmented file whole, so its fragments are
# assembled and the result merged before the freeze. Prints the waiting fragments, fails when any wait.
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
# aihub_deploy_ready DEPLOY_SH: the deploy package's deploy.sh has the server mode (--on-server) the Mac app's
# 「升级…」 runs it in on the AIHub's server; without it the release's aihub series could not be installed.
aihub_deploy_ready() {
  grep -q -e '--on-server' "$1" 2> /dev/null && return 0
  echo "$1 没有服务器模式（--on-server）：Mac 应用的「升级…」在 AIHub 的服务器上用它装部署包，没有它这一版的 aihub 系列装不上（polyforge#302 的 deploy.sh 部分）" >&2
  return 1
}
# aihub_image_ok ARCH VERSION TAR INSPECT WANT_SHA GOT_SHA GOT_VERSION HTTP_CODE: aihub.sh's checks of a built shared
# AIHub image, without Docker. INSPECT is the loaded image's docker image inspect, TAR the archive BuildKit wrote in
# the same build; the rest is what the step read from the image. Passes when the image is linux/ARCH, starts /aihub
# (Entrypoint[0], no Cmd), the archive's index.json names one manifest and its manifest.json's Config is the image's
# ID, /aihub's sha256 is pf's (WANT_SHA, 64 hex), `/aihub --version` is exactly vVERSION and the probe got an HTTP
# status; prints that manifest's digest. A failed check says which, on stderr.
aihub_image_ok() {
  local arch=$1 v=$2 tar=$3 inspect=$4 want=$5 got=$6 version=$7 code=$8 id digest
  id=$(jq -r '.[0].Id // ""' "$inspect" 2> /dev/null)
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "inspect 里没有镜像 ID（$inspect）" >&2; return 1; }
  jq -e --arg a "$arch" '.[0].Os == "linux" and .[0].Architecture == $a' "$inspect" > /dev/null 2>&1 ||
    { echo "镜像平台是 $(jq -r '"\(.[0].Os)/\(.[0].Architecture)"' "$inspect" 2> /dev/null)，应为 linux/$arch" >&2; return 1; }
  jq -e '(.[0].Config.Entrypoint // [])[0] == "/aihub" and ((.[0].Config.Cmd // []) | length) == 0' "$inspect" > /dev/null 2>&1 ||
    { echo "镜像入口是 $(jq -c '.[0].Config.Entrypoint' "$inspect")、Cmd $(jq -c '.[0].Config.Cmd' "$inspect")，应为 /aihub 启动、没有 Cmd" >&2; return 1; }
  digest=$(tar -xOf "$tar" index.json 2> /dev/null | jq -r 'if (.manifests | length) == 1 then .manifests[0].digest else "" end' 2> /dev/null)
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "存档 $tar 的 index.json 不是一个镜像" >&2; return 1; }
  tar -xOf "$tar" manifest.json 2> /dev/null | jq -e --arg c "blobs/sha256/${id#sha256:}" 'length == 1 and .[0].Config == $c' > /dev/null 2>&1 ||
    { echo "存档 $tar 的 config 不是镜像 $id" >&2; return 1; }
  [[ $want =~ ^[0-9a-f]{64}$ && $got == "$want" ]] || { echo "镜像里 /aihub 的 sha256 是「$got」，pf 的 $arch/aihub 是「$want」" >&2; return 1; }
  [[ $version == "v$v" ]] || { echo "/aihub --version 是「$version」，应为 v$v" >&2; return 1; }
  [[ $code =~ ^[1-5][0-9][0-9]$ ]] || { echo "无网络、空 /data 起容器，120 秒内 127.0.0.1:8080 没有 HTTP 应答（「$code」）" >&2; return 1; }
  printf '%s\n' "$digest"
}
# aihub_items W VERSION: stage.sh's aihub items (vm/lib/stage.mjs's shape), one JSON line per arch from aihub.sh's
# W/aihub/polyforge-aihub-<v>-<arch>.json: its archive beside it, the deploy package, imageId, manifestDigest and the
# image's aihub sha256. Fails for a description that is not that arch's.
aihub_items() {
  local w=$1 v=$2 arch f
  for arch in "${ARCHES[@]}"; do
    f=$w/aihub/polyforge-aihub-$v-$arch
    jq -ce --arg a "$arch" --arg f "$f.tar.zst" --arg d "$w/aihub/polyforge-aihub-deploy-$v.tar.gz" \
      'if .platform == "linux/\($a)" then {kind: "aihub", arch: $a, file: $f, deploy: $d,
         payload: {imageId: .imageId, manifestDigest: .manifestDigest, aihub: {sha256: .aihub.sha256}}} else error("platform") end' \
      "$f.json" 2> /dev/null || { echo "aihub_items：$f.json 不是 linux/$arch 的 AIHub 描述" >&2; return 1; }
  done
}

# ---------------------------------------------------------------- versions
# A release version is LINE-dev.N (0.3.0-dev.23) or, from rc.1, LINE-rc.N (0.3.0-rc.1: the beta milestones, named rc so that
# SemVer precedence puts it above every dev build - beta would sort below dev - in this kit, pf-channel, stage.mjs,
# the hosts and the apps alike). Nothing on the distribution channel matches a version pattern of its own: pf-channel
# takes any SemVer version, the VM's Caddy serves files by name.
version_valid() { [[ $1 =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(dev|rc)\.(0|[1-9][0-9]*)$ ]]; }
version_in_line() { version_valid "$1" && [[ ${1%-*} == "$LINE" ]]; }
# 0.3.0-dev.23 -> dev23, 0.3.0-rc.1 -> rc1 (run dir, image tag, Docker name prefix)
version_tag() { local pre=${1#*-}; printf '%s%s\n' "${pre%%.*}" "${pre##*.}"; }
# rehearsal_version LAST: the version a rehearsal signs after the last release LAST (0.3.0-rc.1 -> 0.3.0-rc.2). A test
# channel has no live series, so any version of the line would stage; the next one keeps image tags apart from LAST's.
rehearsal_version() {
  version_in_line "$1" || return 1
  local pre=${1##*-}
  printf '%s-%s.%s\n' "${1%-*}" "${pre%%.*}" "$(( ${pre##*.} + 1 ))"
}
# version_cmp A B: prints -1, 0 or 1. Both are X.Y.Z, X.Y.Z-dev.N or X.Y.Z-rc.N, by SemVer precedence: the core
# numerically, then dev.N < rc.N < X.Y.Z (dev before rc in ASCII), then N numerically.
# Exit 2 (nothing printed) when either is malformed.
version_cmp() {
  local re='^([0-9]+)\.([0-9]+)\.([0-9]+)(-(dev|rc)\.([0-9]+))?$' i x y
  local -a a b
  [[ $1 =~ $re ]] || return 2
  a=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[5]:-}" "${BASH_REMATCH[6]:-}")
  [[ $2 =~ $re ]] || return 2
  b=("${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[5]:-}" "${BASH_REMATCH[6]:-}")
  for i in 0 1 2; do
    x=$((10#${a[i]})) y=$((10#${b[i]}))
    if (( x < y )); then echo -1; return 0; fi
    if (( x > y )); then echo 1; return 0; fi
  done
  if [[ -z ${a[3]} && -z ${b[3]} ]]; then echo 0; return 0; fi
  if [[ -z ${a[3]} ]]; then echo 1; return 0; fi
  if [[ -z ${b[3]} ]]; then echo -1; return 0; fi
  if [[ ${a[3]} < ${b[3]} ]]; then echo -1; return 0; fi
  if [[ ${a[3]} > ${b[3]} ]]; then echo 1; return 0; fi
  x=$((10#${a[4]})) y=$((10#${b[4]}))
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

# ---------------------------------------------------------------- the Mac package's UPGRADE.md
# upgrade_template DIR VERSION: DIR/UPGRADE-<VERSION>.md when this release has its own notes, else DIR/UPGRADE.md.
upgrade_template() {
  if [[ -f $1/UPGRADE-$2.md ]]; then printf '%s\n' "$1/UPGRADE-$2.md"; else printf '%s\n' "$1/UPGRADE.md"; fi
}
# render_upgrade TEMPLATE PREV VIA NEXT ZIP: TEMPLATE with {{PREV}} (the last full release, the owner's package),
# {{VIA}} (what the owner's host ran before this package; only dev.24's and dev.26's own notes use it), {{NEXT}} and
# {{ZIP}} replaced; fails when a placeholder is left.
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
can_hardlink() {   # can_hardlink SRC DEST: a hard link from SRC's tree into the directory DEST works — probed with one
  # of SRC's files (the probe link is removed). Not st_dev: two mounts of one filesystem (a bind mount, as a host
  # container's home and its workspace) share st_dev and link() between them still fails with EXDEV. Fails when SRC
  # has no regular file (nothing to probe with: copying it costs nothing).
  local f probe=$2/.can-hardlink-probe.$$
  f=$(find "$1" -type f -print -quit) && [[ -n $f ]] || return 1
  ln "$f" "$probe" 2> /dev/null || return 1
  rm -f "$probe"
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
mige_hub_image_ok() {   # migrate-e2e's team AIHub image (MIGE_TEAM_HUB_IMAGE*) is on this machine with its pinned ID
  local id
  id=$(docker image inspect --format '{{.Id}}' "$MIGE_TEAM_HUB_IMAGE" 2> /dev/null) || id=''
  [[ $id == "$MIGE_TEAM_HUB_IMAGE_ID" ]] ||
    { echo "$MIGE_TEAM_HUB_IMAGE 不在或 ID 不是 $MIGE_TEAM_HUB_IMAGE_ID（换镜像时 RELEASE_MIGE_TEAM_HUB_IMAGE 与 RELEASE_MIGE_TEAM_HUB_IMAGE_ID 一起给）"; return 1; }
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

# sign_bundle LOG PACKAGE_MJS ARGS...: package.mjs with the channel's signing key DIST_KEY (dev: KEY) on its stdin, output
# appended to LOG. The key never goes into argv, the environment, a copy or a log; xtrace is refused so no shell trace
# shows the call.
sign_bundle() {
  local log=$1
  shift
  [[ $- != *x* ]] || die 'xtrace 开着，拒绝签名'
  if dry; then printf '    $ node %s < %s >> %s 2>&1\n' "$(shq "$@")" "$DIST_KEY" "$log"; return 0; fi
  node "$@" < "$DIST_KEY" >> "$log" 2>&1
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
          # A rehearsal's dry run lists its steps before dev-release.sh has made the run's key.
          [[ -f $pub ]] || { [[ $REHEARSAL == 1 ]] && dry && return 0; echo "没有公钥 $pub" >&2; return 1; }
          if cmp -s "$pub" "$PUBKEY"; then echo 'test 频道不得使用正式签名密钥' >&2; return 1; fi ;;
    *) echo "未知频道：'$channel'（dev、stable、test）" >&2; return 1 ;;
  esac
}
# dist_key_id: the key id this run's envelopes and host images carry. dev/stable: the pinned DEV_KEY_ID (preflight checks
# the public key has it); test: the throwaway public key's own.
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
# site/<path>; PROMOTE.json items only those same site/ paths, its remove only plan.json's site.remove (site/ paths);
# upload/ holds PROMOTE.json and files/site/** only.
# Prints what sneaked in and fails otherwise. dev-release.sh site runs it before rehearse and before publish-vm.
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
# vm_helpers_current STATUS_JSON: the VM's pf-channel, pf-channel-ssh and pf-vm-selfcheck (a `pf-channel status --json`) are the kit's
# bytes (preflight's vm_ready, publish-vm). Otherwise names the ones that differ and the remedy: an older pf-channel
# refuses what this kit stages (dev.31: the base/arm64 series; rc.1: aihub/amd64 and aihub/arm64), so the first release after a kit change reinstalls them.
vm_helpers_current() {
  local h vm kit bad=''
  for h in pf-channel pf-channel-ssh pf-vm-selfcheck; do
    vm=$(jq -r --arg h "$h" '.helpers[$h] // "无"' "$1" 2> /dev/null) kit=$(sha256sum "$VM_KIT/files/$h" | cut -d ' ' -f1)
    [[ $vm == "$kit" ]] || bad+="${bad:+、}$h（VM ${vm:0:12}，kit ${kit:0:12}）"
  done
  [[ -z $bad ]] || { echo "VM 上的 $bad 与 kit 不同：先用 vm/provision.sh 重装 VM 上的 pf-channel、pf-channel-ssh 与 pf-vm-selfcheck（只装 kit 的字节，不动频道内容；dev.31 起 kit 发 base/arm64 系列、rc.1 起发 aihub/amd64 与 aihub/arm64 系列，旧的 pf-channel 拒收），再重跑这一步" >&2; return 1; }
}
# vm_room STATUS_JSON UPLOAD_DIR: the VM (a `pf-channel status --json`) has room for UPLOAD_DIR: disk_free_bytes >= 2 x
# its bytes + 1 GiB (plan v1 §4.2: the upload lands in incoming/, promote links it into place; the margin keeps the
# ledger, pointers/ and Caddy's logs writable). Says what is missing otherwise.
vm_room() {
  local free size need
  free=$(jq -er '.disk_free_bytes | select(type == "number" and . >= 0)' "$1" 2> /dev/null) ||
    { echo "VM 的 status 没有可用的 disk_free_bytes（没有这个字段：VM 上的 pf-channel 比 kit 旧，先跑 vm/provision.sh；-1：VM 读不了磁盘）" >&2; return 1; }
  size=$(find "$2" -type f -printf '%s\n' | awk '{ s += $1 } END { printf "%d\n", s }')
  need=$((2 * size + 1024 * 1024 * 1024))
  (( free >= need )) ||
    { echo "VM 剩余 $free B，本次上传 $size B，需要 ≥ 2×上传量＋1 GiB = $need B：先 prune-vm 修剪或扩容 VM 磁盘" >&2; return 1; }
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
# arm64_runs IMAGE: an arm64 container of IMAGE (local; preflight passes the recorded arm64 host image) runs `uname -m`
# and says aarch64, i.e. the Docker host emulates arm64 for the images, drill and export steps (A2: binfmt's
# qemu-aarch64 registration is lost when that host reboots; dev.29's release stalled on it). Says how to fix it.
arm64_runs() {
  local got
  docker rm -f "${PFX}arm64-probe" > /dev/null 2>&1 || true
  got=$(docker run --rm --name "${PFX}arm64-probe" --network none --platform linux/arm64 --entrypoint uname "$1" -m 2>&1)
  [[ $got == aarch64 ]] && return 0
  echo "arm64 容器里 uname -m 是「${got:-空}」，应为 aarch64：Docker 宿主没有注册 binfmt 的 qemu-aarch64（宿主重启后会丢）。重新注册：docker run --privileged --rm tonistiigi/binfmt --install arm64，再重跑 preflight" >&2
  return 1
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
# REHEARSAL: 1 for dev-release.sh --rehearsal (rehearsal_context), else 0.
CONTEXT_VARS=(MODE VERSION TAG PFX W L CREATED PUBLISHED DIST_CHANNEL SECURITY WANT_COMMIT REHEARSAL
  LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT
  FULL_VERSION FULL_RUN FULL_IMAGE_arm64 FULL_IMAGE_ID_arm64 FULL_IMAGE_amd64 FULL_IMAGE_ID_amd64 FULL_INSTALLER)
need_context() {
  local name
  # From the environment (dev-release.sh exports them); unset means empty.
  : "${MODE:=}" "${VERSION:=}" "${TAG:=}" "${PFX:=}" "${W:=}" "${L:=}" "${CREATED:=}"
  : "${PUBLISHED:=}" "${DIST_CHANNEL:=}" "${SECURITY:=false}" "${WANT_COMMIT:=}" "${REHEARSAL:=0}"
  : "${LAST_VERSION:=}" "${LAST_MODE:=}" "${LAST_RUN:=}" "${LAST_COMMIT:=}"
  : "${FULL_VERSION:=}" "${FULL_RUN:=}" "${FULL_IMAGE_arm64:=}" "${FULL_IMAGE_ID_arm64:=}" "${FULL_IMAGE_amd64:=}"
  : "${FULL_IMAGE_ID_amd64:=}" "${FULL_INSTALLER:=}"
  for name in "${CONTEXT_VARS[@]}"; do [[ -v $name ]] || die "CONTEXT_VARS 与 need_context 不一致：$name"; done
  for name in MODE VERSION TAG PFX W L; do [[ -n ${!name:-} ]] || die "缺少运行上下文 $name（请用 dev-release.sh 运行）"; done
  P=$W/source/apps   # the frozen commit's product tree (freeze.sh)
}

# ---------------------------------------------------------------- snapshot and Docker helpers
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
# a link to it); then the Electron binary (test:desktop, package:mac). Under the kit's umask 022 (dev-release.sh,
# precheck.sh; a shell's 077 left node_modules 0700/0600): images' test-in-image.sh mounts node_modules into the image,
# where the tests run as node (1000:1000) and must read it; the run directory W stays 0700, and a bind mount needs no
# traversable parent. A clean install: npm ci empties node_modules but keeps the
# directory, so a deps re-run over a tree installed under 077 kept its 0700 root; SRC/node_modules and every workspace's
# node_modules (package-lock.json's workspaces; the client's, with the electron link, among them) are removed first.
# Dry-run aware: the deps step, precheck --gates.
snapshot_deps() {
  local src=$1 log=$2 client=$1/apps/client ws list=''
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
# ---------------------------------------------------------------- the integration gate record (owner 12-04, 12-05)
# gate_fingerprint COMMIT SRC: what a gate result holds for, one "key<TAB>value" line each: the commit, then the
# toolchain (lib/toolchain-fingerprint.sh, its one definition: root lockfile, Node, npm, Go, Playwright and its
# browsers under PLAYWRIGHT_BROWSERS_PATH) and the environment (its env.* lines). SRC is the installed snapshot's root. precheck.sh --gates records it; the
# verify step computes its own; a check's earlier result is reused per check (lib/verify-items.sh verify_plan).
gate_fingerprint() {
  printf 'commit\t%s\n' "$1"
  bash "$LIB/toolchain-fingerprint.sh" "$2"
}
# gate_record_write RECORD FINGERPRINT_FILE CODES WORK: RECORD, written whole (tmp + rename): the fingerprint lines,
# recorded <UTC>, work <WORK>, then "item<TAB>name<TAB>rc<TAB>log<TAB>from" per line of CODES (exit-codes.tsv; from:
# run, or the record the result was reused from).
gate_record_write() {
  local rec=$1 tmp
  mkdir -p "$(dirname -- "$rec")" || return 1
  tmp=$(dirname -- "$rec")/.$(basename -- "$rec").tmp
  { cat "$2"; printf 'recorded\t%s\nwork\t%s\n' "$(utc)" "$4"
    awk -F '\t' '{ printf "item\t%s\t%s\t%s\t%s\n", $1, $2, $5, ($6 == "" ? "run" : $6) }' "$3"; } > "$tmp" && mv -f "$tmp" "$rec"
}
# gate_record_rc RECORD NAME: NAME's exit code in RECORD when it is there exactly once, else nothing.
gate_record_rc() {
  awk -F '\t' -v s="$2" '$1 == "item" && $2 == s { n++; rc = $3 } END { if (n == 1) print rc }' "$1" 2> /dev/null
}

# cleanup_prefix PREFIX: remove the containers, volumes and networks whose names start with PREFIX (this run's,
# pf286-devN-, pf286-rcN- or a rehearsal's pf286-rh-devN- / pf286-rh-rcN-...). Nothing else: other names, and the retired
# channel server pf286-dev-bundle-http (should a machine still run it), are never touched.
cleanup_prefix() {
  local prefix=$1 item
  [[ $prefix =~ ^pf286-(rh-)?(dev|rc)[0-9]+- ]] || die "拒绝清理前缀 $prefix"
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

# ---------------------------------------------------------------- rehearsal (dev-release.sh --rehearsal)
# rehearsal_context: a rehearsal publishes the test channel with the key dev-release.sh made in the run directory, so
# the release's private key is never read and nothing it signs verifies on a dev host. It reads the release state and
# the artifacts through W's copies (dev-release.sh links them in): what a rehearsal writes there (a scan cache, a first
# archive of a new base level) never becomes the next release's input. The copies are hard links where possible, so
# no step may rewrite an artifact in place (none does: they are written once and then only read).
rehearsal_context() {
  DIST_CHANNEL=test DIST_KEY_NAME=test
  DIST_KEY=$W/rehearsal-key/private.pem DIST_PUBKEY=$W/rehearsal-key/public.pem
  STATE_DIR=$W/state ARTIFACTS=$W/artifacts
}
[[ $REHEARSAL != 1 || -z ${W:-} ]] || rehearsal_context
