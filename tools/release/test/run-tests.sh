#!/usr/bin/env bash
# Unit tests of the kit's pure logic (lib/common.sh): version compare, channel assertions, publish decisions, steps.tsv
# and --resume, run-dir lookup, env files, the step plans, the cleanup guard, the signing plumbing, the snapshot
# fingerprint. Everything runs in a temp directory with a throwaway Ed25519 key and a simulated channel: no real
# channel, key, Docker or network. Exit code: 0 when every case passes.
# The bash -c snippets read their own $1.. at run time: single quotes are meant. Helpers like vrf take their arguments
# from the ok/no wrappers, which shellcheck does not follow.
# shellcheck disable=SC2016,SC2119,SC2120
set -uo pipefail
# The kit's run-time knobs never come from the caller's environment: a VERIFY_* left in a shell would change what the
# verify cases see. Cases that need one set it. (The gates' GATE_REUSE is not the kit's: it reads VERIFY_REUSE.)
unset VERIFY_REUSE VERIFY_ONLY VERIFY_PARALLEL VERIFY_PARALLEL_MAX_LOAD VERIFY_BROWSER_WORKERS
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
# Use the checked-in public pin without loading an operator's config or signing key.
grep -F '{"channel":"dev","origins":' "$HERE/../../../apps/workstation/boot/CONTRACT.md" |
  jq -er '.publicKeyPem' > "$T/baseline-public.pem" || exit 1
cat > "$T/release.env" <<CFG
PF_RELEASE_PUBLIC_KEY=$T/baseline-public.pem
PF_RELEASE_DATA_DIR=$T/data
PF_RELEASE_DL_ORIGIN=https://fixture-dl.invalid
PF_RELEASE_SITE_ORIGIN=https://fixture-site.invalid
PF_RELEASE_SIGNING_KEY=$T/no-signing-key.pem
PF_RELEASE_MIRROR=$T/no-mirror
PF_RELEASE_STATE_DIR=$T/no-state
PF_RELEASE_SCRATCH=$T/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=pubtest
PF_RELEASE_VM_PUB_KEY=$T/no-pub-key
CFG
chmod 600 "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env
# No case writes a gate record into the real release data or takes the real heavy lock.
export RELEASE_GATE_RECORDS=$T/gate-records RELEASE_HEAVY_LOCK=$T/heavy.lock RELEASE_RUN_LOCK=$T/run.lock
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
# No case may reach the real Docker, even with a broken guard: a fake docker comes first on PATH, logs, and fails.
mkdir -p "$T/fakebin"
printf '#!/bin/sh\necho "docker $*" >> "%s/docker-calls"\nexit 1\n' "$T" > "$T/fakebin/docker"
chmod +x "$T/fakebin/docker"
export PATH=$T/fakebin:$PATH
pass=0 fail=0
ok() {   # ok NAME CMD...: CMD succeeds (in a subshell: die/exit stay inside)
  local name=$1
  shift
  if ( "$@" ) < /dev/null > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$name"; sed 's/^/    /' "$T/out"; fi
}
no() {   # no NAME CMD...: CMD fails
  local name=$1
  shift
  if ( "$@" ) < /dev/null > "$T/out" 2>&1; then fail=$((fail + 1)); printf 'FAIL（应失败）%s\n' "$name"; sed 's/^/    /' "$T/out"; else pass=$((pass + 1)); fi
}
eq() {   # eq NAME WANT CMD...: CMD's stdout is WANT
  local name=$1 want=$2 got
  shift 2
  got=$( ( "$@" ) < /dev/null 2> /dev/null )
  if [[ $got == "$want" ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 %q 得 %q\n' "$name" "$want" "$got"; fi
}

# ---------------------------------------------------------------- versions
ok '0.3.0-dev.23 合法' version_valid 0.3.0-dev.23
ok '正式版号合法' version_valid 0.3.0
ok 'RC 的开发号合法' version_valid 0.3.0-rc.4.dev.2
ok '正式版的开发号合法' version_valid 0.3.0.dev.1
ok '桥接版本合法' version_valid 0.3.0-rc.3.1
no '开发号从 1 起' version_valid 0.3.0-rc.4.dev.0
no '旧 dev 线没有开发号' version_valid 0.3.0-dev.4.dev.1
no '前导零' version_valid 0.3.0-dev.023
ok '0.3.0-rc.1 合法（rc 里程碑的预发布）' version_valid 0.3.0-rc.1
no 'beta 不是本线的预发布词（SemVer 下 beta 排在 dev 之前）' version_valid 0.3.0-beta.1
no 'rc 前导零' version_valid 0.3.0-rc.01
no '缺 rc 号' version_valid 0.3.0-rc
no '带 v' version_valid v0.3.0-dev.1
ok '属于 0.3.0 线' version_in_line 0.3.0-dev.7
no '不属于 0.3.0 线' version_in_line 0.4.0-dev.1
eq 'tag' dev23 version_tag 0.3.0-dev.23
ok 'rc 属于 0.3.0 线' version_in_line 0.3.0-rc.1
no 'rc 不属于 0.3.0 线' version_in_line 0.3.1-rc.1
eq 'rc 的 tag' rc1 version_tag 0.3.0-rc.1
eq 'rc 的 tag（两位）' rc12 version_tag 0.3.0-rc.12
eq 'RC 开发号的 tag' rc4dev2 version_tag 0.3.0-rc.4.dev.2
eq '桥接版本的 tag 不与 rc.31 相撞' rc3-1 version_tag 0.3.0-rc.3.1
eq '正式版的 tag' v0-3-0 version_tag 0.3.0
eq '正式版开发号的 tag' v0-3-0dev1 version_tag 0.3.0.dev.1
ok 'RC 开发号属于 0.3.0 线' version_in_line 0.3.0-rc.4.dev.2
ok '正式版属于 0.3.0 线' version_in_line 0.3.0
eq 'RC 开发号排在 RC 之前' -1 version_cmp 0.3.0-rc.4.dev.2 0.3.0-rc.4
eq 'RC 开发号排在上一个 RC 之后' 1 version_cmp 0.3.0-rc.4.dev.1 0.3.0-rc.3
eq '桥接版本在 rc.3 与 rc.4 之间' '1 -1' bash -c '. "$1"; printf "%s %s" "$(version_cmp 0.3.0-rc.3.1 0.3.0-rc.3)" "$(version_cmp 0.3.0-rc.3.1 0.3.0-rc.4)"' _ "$LIB/common.sh"
eq '23 > 22' 1 version_cmp 0.3.0-dev.23 0.3.0-dev.22
eq '9 < 10（数值比较）' -1 version_cmp 0.3.0-dev.9 0.3.0-dev.10
eq '同号' 0 version_cmp 0.3.0-dev.13 0.3.0-dev.13
eq '正式版高于其 dev' 1 version_cmp 0.3.0 0.3.0-dev.99
eq 'dev 低于正式版' -1 version_cmp 0.3.0-dev.99 0.3.0
eq 'minor 优先' 1 version_cmp 0.4.0-dev.1 0.3.0-dev.99
eq 'patch 优先' -1 version_cmp 0.3.0-dev.50 0.3.1-dev.1
no '前导零不是发布版本' version_cmp 0.3.0-dev.10 0.3.0-dev.09
no '格式错' version_cmp 0.3.0-dev.x 0.3.0-dev.1
no 'beta 不比' version_cmp 0.3.0-beta.1 0.3.0-dev.1
# The release order (packages/shared/src/release-order.mjs): every pair compares by position.
VERSION_ORDER=(0.2.9 0.3.0-dev.9 0.3.0-dev.10 0.3.0-dev.31 0.3.0-rc.1 0.3.0-rc.2 0.3.0-rc.3 0.3.0-rc.3.1 0.3.0-rc.4.dev.1
  0.3.0-rc.4.dev.2 0.3.0-rc.4 0.3.0-rc.10 0.3.0.dev.1 0.3.0 0.3.1-dev.1 0.3.1-rc.1 0.3.1 0.10.0)
order_ok() {
  local i j want got
  for i in "${!VERSION_ORDER[@]}"; do
    for j in "${!VERSION_ORDER[@]}"; do
      want=$(( (i > j) - (i < j) ))
      got=$(version_cmp "${VERSION_ORDER[i]}" "${VERSION_ORDER[j]}") || { echo "${VERSION_ORDER[i]} ${VERSION_ORDER[j]}: 格式错"; return 1; }
      [[ $got == "$want" ]] || { echo "${VERSION_ORDER[i]} ${VERSION_ORDER[j]}: 要 $want 得 $got"; return 1; }
    done
  done
}
ok '发布顺序 dev.N < rc.N < 正式版（两两比较）' order_ok

# ---------------------------------------------------------------- a throwaway signing key
openssl genpkey -algorithm ed25519 -out "$T/test-private.pem" 2> /dev/null
openssl pkey -in "$T/test-private.pem" -pubout -out "$T/test-public.pem" 2> /dev/null
no '缺 manifest：失败' manifest_version "$T/nowhere"
ok '老格式的步骤脚本、冒烟脚本与帮手函数都已删除' bash -c '. "$1"
  for f in steps/publish-legacy.sh steps/smoke.sh smoke/smoke.py smoke/legacy-image-check.mjs; do [[ ! -e $2/$f ]] || { echo "还在：$f"; exit 1; }; done
  for fn in assert_newer_than_channel publish_action extra_hop dev2_takes_bundle; do ! declare -F "$fn" > /dev/null || { echo "还在：$fn"; exit 1; }; done' \
  _ "$LIB/common.sh" "$LIB"

# ---------------------------------------------------------------- steps.tsv and --resume
S=$T/steps.tsv
printf '# step\trc\tstarted\tended\tlog\n' > "$S"
read -r -a BP <<< "$(plan_for bundle)"
steps_record "$S" preflight 0 a b l
steps_record "$S" baseline 0 a b l
steps_record "$S" freeze 1 a b l
eq '最新退出码' 1 steps_last_rc "$S" freeze
eq '未运行为空' '' steps_last_rc "$S" verify
eq '文件不存在为空' '' steps_last_rc "$T/none.tsv" verify
ok '从失败的 freeze 续跑' resume_check "$S" freeze "${BP[@]}"
ok '从第一步续跑总可以' resume_check "$S" preflight "${BP[@]}"
no '越过失败的 freeze 续跑：拒绝' resume_check "$S" deps "${BP[@]}"
steps_record "$S" freeze 0 a b l
eq '重跑后最新为 0' 0 steps_last_rc "$S" freeze
ok 'freeze 修好后从 deps 续跑' resume_check "$S" deps "${BP[@]}"
no '跳过未运行的 deps：拒绝' resume_check "$S" verify "${BP[@]}"
no 'bundle 计划里没有 images' resume_check "$S" images "${BP[@]}"
no '未知步骤' resume_check "$S" nope "${BP[@]}"

# ---------------------------------------------------------------- plans
read -r -a FP <<< "$(plan_for full)"
idx() { local i=0 s; for s in "${@:2}"; do [[ $s == "$1" ]] && { echo "$i"; return 0; }; i=$((i + 1)); done; echo -1; }
eq 'bundle 计划（dev2 冻结：没有 smoke-amd64、publish-legacy）' 'preflight baseline freeze deps verify pf aihub package bundle-check migrate-e2e smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for bundle
no '未知模式' plan_for quick
ok 'full 含 bundle 的全部步骤' bash -c 'for s in '"${BP[*]}"'; do [[ " '"${FP[*]}"' " == *" $s "* ]] || exit 1; done'
for s in base images caddy installer mac drill verify-installer ssh-e2e smoke-local; do
  ok "full 有 $s" test "$(idx "$s" "${FP[@]}")" -ge 0
  ok "bundle 没有 $s" test "$(idx "$s" "${BP[@]}")" -lt 0
done
for s in ghcr publish-installer publish; do
  ok "两个计划都没有 $s（M 起删除/改名）" test "$(idx "$s" "${FP[@]}")" -lt 0 -a "$(idx "$s" "${BP[@]}")" -lt 0
done
for plan in BP FP; do
  declare -n p=$plan
  ok "$plan：先冻结后验证" test "$(idx freeze "${p[@]}")" -lt "$(idx verify "${p[@]}")"
  ok "$plan：签名在核对之前" test "$(idx package "${p[@]}")" -lt "$(idx bundle-check "${p[@]}")"
  ok "$plan：Bundle 核对之后跑迁移端到端" test "$(idx bundle-check "${p[@]}")" -lt "$(idx migrate-e2e "${p[@]}")"
  ok "$plan：stage → gates → rehearse → publish-vm → prune-vm（dev2 冻结：没有 publish-legacy、老格式冒烟）" bash -c '
    [[ $1 == *" stage gates rehearse publish-vm prune-vm "* && $1 != *" publish-legacy "* && $1 != *" smoke-amd64 "* && $1 != *" smoke-arm64 "* ]]' _ " ${p[*]} "
  # Every check runs before anything is published: a failed smoke or test leaves the channel and /bundle/dev2 untouched.
  for s in verify verify-installer bundle-check migrate-e2e base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle android-smoke knob-audit stage gates rehearse; do
    [[ $(idx "$s" "${p[@]}") -ge 0 ]] || continue
    ok "$plan：$s 在任何发布之前" test "$(idx "$s" "${p[@]}")" -lt "$(idx publish-vm "${p[@]}")"
  done
  ok "$plan：发布后才恢复 Docker 基线" test "$(idx prune-vm "${p[@]}")" -lt "$(idx docker-restore "${p[@]}")"
  eq "$plan：最后是 secret-scan、handoff" 'secret-scan handoff' echo "${p[@]: -2}"
  unset -n p
done
ok 'full：B 在主机镜像之前，镜像在 caddy、安装包、Mac 包之前' bash -c '[[ $1 == *" base images caddy installer mac "* ]]' _ " ${FP[*]} "
ok 'full：Mac 包（mac 信封）在 stage 之前' test "$(idx mac "${FP[@]}")" -lt "$(idx stage "${FP[@]}")"
eq 'full 计划（dev2 冻结：没有 smoke-amd64、smoke-arm64、publish-legacy）' 'preflight baseline freeze deps verify verify-installer pf aihub package bundle-check migrate-e2e base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for full
# SEEDLESS: three release types (bundle frequent, app clients, image rare) and full = all three once (dev.27).
eq 'app 计划' 'preflight baseline freeze deps verify mac android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for app
eq 'image 计划' 'preflight baseline freeze deps verify verify-installer pf package bundle-check migrate-e2e base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff' plan_for image
read -r -a APL <<< "$(plan_for app)"
read -r -a IPL <<< "$(plan_for image)"
ok 'full = image ∪ bundle ∪ app（每一步都在 full 里）' bash -c 'for s in $1; do [[ " $2 " == *" $s "* ]] || { echo "full 缺 $s"; exit 1; }; done' _ "${IPL[*]} ${BP[*]} ${APL[*]}" "${FP[*]}"
for s in pf package bundle-check migrate-e2e base images caddy installer smoke-bundle; do
  ok "app 没有 $s（只发客户端）" test "$(idx "$s" "${APL[@]}")" -lt 0
done
ok "image 没有 android-smoke（客户端 APK 不随镜像发）" test "$(idx android-smoke "${IPL[@]}")" -lt 0
for s in publish-legacy smoke-amd64 smoke-arm64; do
  no "不再是步骤：$s（没有超时上限）" step_limits "$s"
  ok "不再是步骤：$s（没有标题）" test "$(step_title "$s")" = '?'
done
for s in mac android-smoke base images installer; do ok "bundle 没有 $s（bundle 从不发客户端或镜像）" test "$(idx "$s" "${BP[@]}")" -lt 0; done
for plan in APL IPL; do
  declare -n p=$plan
  ok "$plan：stage → gates → rehearse → publish-vm → prune-vm，检查都在 stage 之前" bash -c '
    [[ $1 == *" stage gates rehearse publish-vm prune-vm "* ]] || exit 1
    for s in verify mac android-smoke knob-audit smoke-local smoke-bundle drill images; do
      [[ $1 != *" $s "* || "${1%% stage *} " == *" $s "* ]] || exit 1; done' _ " ${p[*]} "
  eq "$plan：最后是 secret-scan、handoff" 'secret-scan handoff' echo "${p[@]: -2}"
  unset -n p
done
ok 'smoke-bundle 在 package（及 images）之后、stage 之前（bundle、image、full）' bash -c '
  . "$1"; for m in bundle image full; do p=" $(plan_for $m) "; [[ $p == *" package "*" smoke-bundle "*" stage "* ]] || exit 1
    [[ $m == bundle || $p == *" images "*" smoke-bundle "* ]] || exit 1; done' _ "$LIB/common.sh"
eq 'stage_kinds bundle：Bundle 信封与共享 AIHub（polyforge#302；从不发 APK、Mac）' 'bundle-envelope aihub' stage_kinds bundle
eq 'stage_kinds app' 'mac android' stage_kinds app
eq 'stage_kinds image' 'image mac' stage_kinds image
eq 'stage_kinds full' 'bundle-envelope aihub image mac android' stage_kinds full
# polyforge#302: the shared AIHub ships with every Bundle of its release (server before client; gate ② compares it with
# the same upload's Bundle), built from pf's aihub right after pf; image and app runs upload no Bundle, so no aihub.
ok 'aihub 步：bundle、full 里紧跟 pf；image、app 没有' bash -c '. "$1"; for m in bundle full; do [[ " $(plan_for $m) " == *" pf aihub "* ]] || exit 1; done
  for m in image app; do [[ " $(plan_for $m) " != *" aihub "* ]] || exit 1; done' _ "$LIB/common.sh"
ok 'aihub 步有标题、超时与停滞阈值' bash -c '. "$1"; [[ $(step_title aihub) != "?" ]] && step_limits aihub > /dev/null' _ "$LIB/common.sh"
# Lanes live on each host (the Bundle's factory lanes, installed under its data dir): no step writes an AIHub's lanes.
ok '没有 lanes 步：每种模式的计划与演练都没有' bash -c '. "$1"
  for m in bundle full image app site; do [[ " $(plan_for $m) " != *" lanes "* ]] || exit 1; done
  [[ " $(rehearsal_plan full) " != *" lanes "* ]]' _ "$LIB/common.sh"
LC=$T/lanes-cfg
mkdir -p "$LC"
ok '发布配置读开发者名单刷新的三个可选键 PF_RELEASE_AIHUB_ORIGIN、PF_RELEASE_AIHUB_ADMIN_KEY、PF_RELEASE_VM_DEVLIST_KEY' bash -c '
  cp "$PF_RELEASE_CONFIG" "$2/release.env" &&
  printf "PF_RELEASE_AIHUB_ORIGIN=https://hub.example.org\nPF_RELEASE_AIHUB_ADMIN_KEY=%s/k\nPF_RELEASE_VM_DEVLIST_KEY=%s/d\n" "$2" "$2" >> "$2/release.env" &&
  chmod 600 "$2/release.env" && PF_RELEASE_CONFIG=$2/release.env bash -c ". \"\$1\"; [[ \$PF_RELEASE_AIHUB_ORIGIN == https://hub.example.org && \$PF_RELEASE_AIHUB_ADMIN_KEY == \$2/k && \$PF_RELEASE_VM_DEVLIST_KEY == \$2/d ]]" _ "$1" "$2"' _ "$LIB/common.sh" "$LC"
no '发布配置：PF_RELEASE_AIHUB_ORIGIN 带路径、PF_RELEASE_AIHUB_ADMIN_KEY 不是绝对路径 → 拒绝' bash -c '
  cp "$PF_RELEASE_CONFIG" "$2/bad.env" && printf "PF_RELEASE_AIHUB_ORIGIN=https://hub.example.org/api\nPF_RELEASE_AIHUB_ADMIN_KEY=relative\n" >> "$2/bad.env" &&
  chmod 600 "$2/bad.env" && PF_RELEASE_CONFIG=$2/bad.env bash -c ". \"\$1\"" _ "$1"' _ "$LIB/common.sh" "$LC"
# live_official: the channel's live Bundle's official set (package passes it as --official-history).
LO=$T/live-official
mkdir -p "$LO/mroot"
ok 'live_official：频道没有上线 Bundle → 不写文件、成功' bash -c '. "$1"; live_official "$2/mroot" dev amd64 "$2/out.json" && [[ ! -e $2/out.json ]]' _ "$LIB/common.sh" "$LO"
ok 'live_official：上线 Bundle 验不过签 → 失败' bash -c '. "$1"; mkdir -p "$2/mroot/dl/channels/dev/bundle/amd64" && echo "{}" > "$2/mroot/dl/channels/dev/bundle/amd64/manifest.json"
  ! P=$3 live_official "$2/mroot" dev amd64 "$2/out.json"' _ "$LIB/common.sh" "$LO" "$APPS"
ok 'live_official：Bundle 的 workflows.zip 带 _official.json → 写出；不带（更早的版本）→ 不写、成功' bash -c '. "$1"
  python3 -c "import sys, zipfile
with zipfile.ZipFile(sys.argv[1] + \"/with.zip\", \"w\") as z: z.writestr(\"workflows/_official.json\", \"{\\\"version\\\":1}\")
with zipfile.ZipFile(sys.argv[1] + \"/without.zip\", \"w\") as z: z.writestr(\"workflows/develop/workflow.yaml\", \"x\")" "$2" &&
  ZD=$2 && bundle_component() { echo "$ZD/$Z"; } && Z=with.zip live_official "$2/mroot" dev amd64 "$2/a.json" && grep -q version "$2/a.json" &&
  Z=without.zip live_official "$2/mroot" dev amd64 "$2/b.json" && [[ ! -e $2/b.json ]]' _ "$LIB/common.sh" "$LO"
ok 'package：把频道上线 Bundle 的官方车道表作 --official-history 传给 package.mjs（演练不传）' bash -c '
  grep -q "live_official \"\$MIRROR_ROOT\" \"\$DIST_CHANNEL\"" "$1" && grep -q "\"\${history\[@\]}\"" "$1" && grep -q "(( ! REHEARSAL )) || break" "$1"' _ "$LIB/steps/package.sh"
no 'stage_kinds：未知模式' stage_kinds site
ok 'builds_images：image、full' bash -c '. "$1"; builds_images image && builds_images full && ! builds_images bundle && ! builds_images app' _ "$LIB/common.sh"
ok 'dev-release.sh 接受 app、image、--security（dry-run 列出计划）' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" app --version 0.3.0-dev.40 --channel dev --security --dry-run 2>&1)
  [[ $out == *"[1/"*"preflight"* || $out == *"== [1/"* ]] && [[ $out == *"android-smoke"* && $out != *"publish-legacy —"* ]]' _ "$KIT" "$T"
ok 'dev-release.sh full --version 0.3.0-rc.1（rc.1）：dry-run 列出计划，运行前缀 pf286-rc1-' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" full --version 0.3.0-rc.1 --channel dev --dry-run 2>&1)
  [[ $out == *"preflight"* && $out == *"Docker 前缀 pf286-rc1-"* && $out != *"--version 必须是"* ]]' _ "$KIT" "$T"
no 'dev-release.sh：--version 0.3.0-beta.1 → 拒绝' env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" full --version 0.3.0-beta.1 --channel dev --dry-run
# One pipeline for the three public channels: only the target directory differs; the key name is always dev.
for ch in release rc dev; do
  ok "dev-release.sh bundle --channel $ch（dry-run）：签名用钥匙名 dev、发到 /channels/$ch" bash -c '
    out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" bundle --version 0.3.0-rc.5.dev.1 --channel "$3" --dry-run 2>&1)
    [[ $out == *"频道 $3（"*"/channels/$3）"* && $out == *"--channel $3 "* && $out == *"--key-name dev "* &&
      $out == *"Docker 前缀 pf286-rc5dev1-"* ]] || { printf "%s\n" "$out" | tail -n 40; exit 1; }' _ "$KIT" "$T" "$ch"
done
ok 'dev-release.sh full --channel release --version 0.3.0（dry-run）：正式版号走同一条流程' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" full --version 0.3.0 --channel release --dry-run 2>&1)
  [[ $out == *"Docker 前缀 pf286-v0-3-0-"* && $out == *"root: /channels/release"* ]] || { printf "%s\n" "$out" | tail -n 40; exit 1; }' _ "$KIT" "$T"
no 'dev-release.sh：没有 stable 频道' env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" bundle --version 0.3.0-rc.5 --channel stable --dry-run
no 'dev-release.sh：test 频道只用于演练与只发主页' env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" bundle --version 0.3.0-rc.5 --channel test --dry-run
eq 'dist_key_name：公开频道都是 dev，test 是 test' 'dev dev dev test' bash -c '. "$1"; echo $(dist_key_name release) $(dist_key_name rc) $(dist_key_name dev) $(dist_key_name test)' _ "$LIB/common.sh"
eq 'last_full_file：每个频道一份上次 full 的状态' "$STATE_DIR/last-full-rc.env" last_full_file rc
eq 'latest_alias：mac 指针 → 302 到其文件' "$DL_ORIGIN/channels/dev/mac/latest $DL_ORIGIN/channels/dev/mac/Polyforge-0.3.0-dev.27-arm64.zip" \
  latest_alias dl/channels/dev/mac/manifest.json Polyforge-0.3.0-dev.27-arm64.zip
eq 'latest_alias：base/amd64' "$DL_ORIGIN/channels/dev/base/amd64/latest $DL_ORIGIN/channels/dev/base/amd64/f.tar.zst" latest_alias dl/channels/dev/base/amd64/manifest.json f.tar.zst
eq 'latest_alias：Bundle 没有别名' '' latest_alias dl/channels/dev/bundle/amd64/manifest.json x
eq 'latest_alias：index.json 没有别名' '' latest_alias dl/channels/dev/index.json x
eq 'latest_alias：test 频道没有别名路由（Caddy 只给 release、rc、dev）' '' latest_alias dl/channels/test/mac/manifest.json x
eq 'latest_alias：rc 的 mac' "$DL_ORIGIN/channels/rc/mac/latest $DL_ORIGIN/channels/rc/mac/f.zip" latest_alias dl/channels/rc/mac/manifest.json f.zip
eq 'latest_alias：release 的 android' "$DL_ORIGIN/channels/release/android/latest $DL_ORIGIN/channels/release/android/f.apk" latest_alias dl/channels/release/android/manifest.json f.apk
eq 'latest_alias：没有 stable 频道' '' latest_alias dl/channels/stable/mac/manifest.json f.zip
no 'latest_alias：文件名不合规' latest_alias dl/channels/dev/installer/manifest.json '../x'
ok 'publish-vm：公网后检查核对 latest 别名（302 到指针的文件）' grep -q 'latest_alias "$rel"' "$LIB/steps/publish-vm.sh"
# The VM's helpers against the kit (preflight's vm_ready, publish-vm): dev.31's pf-channel knows base/arm64, a dev.30
# one refuses it, so the first dev.31 release stops here until vm/provision.sh reinstalls them, and says so.
mkdir -p "$T/helpers"
helpers_status() {   # helpers_status PF_CHANNEL_SHA PF_CHANNEL_SSH_SHA: a status --json with those helper sha256s (pf-vm-selfcheck the kit's)
  jq -n --arg a "$1" --arg b "$2" --arg c "$(sha256sum "$VM_KIT/files/pf-vm-selfcheck" | cut -d ' ' -f1)" \
    '{helpers: {"pf-channel": (if $a == "null" then null else $a end), "pf-channel-ssh": $b, "pf-vm-selfcheck": $c}}' > "$T/helpers/vm.json"
}
KIT_PFC=$(sha256sum "$VM_KIT/files/pf-channel" | cut -d ' ' -f1) KIT_PFCS=$(sha256sum "$VM_KIT/files/pf-channel-ssh" | cut -d ' ' -f1)
helpers_status "$KIT_PFC" "$KIT_PFCS"
ok 'vm_helpers_current：VM 的两个 helper 是 kit 的字节 → 通过' vm_helpers_current "$T/helpers/vm.json"
helpers_status "$(printf 'd%.0s' {1..64})" "$KIT_PFCS"
no 'vm_helpers_current：VM 上是旧的 pf-channel → 停' vm_helpers_current "$T/helpers/vm.json"
ok 'vm_helpers_current：停下时说哪一个不同、先用 vm/provision.sh 重装（不动频道内容）、旧的拒收 base/arm64 与 aihub 系列' bash -c '
  out=$(. "$1"; vm_helpers_current "$2" 2>&1); [[ $out == *"VM 上的 pf-channel（VM dddddddddddd，kit "*"） 与 kit 不同"* && $out != *"pf-channel-ssh（VM"* &&
    $out == *"先用 vm/provision.sh 重装 VM 上的 pf-channel、pf-channel-ssh 与 pf-vm-selfcheck"* && $out == *"不动频道内容"* && $out == *"base/arm64"* && $out == *"aihub/amd64 与 aihub/arm64"* ]]' \
  _ "$LIB/common.sh" "$T/helpers/vm.json"
helpers_status null "$KIT_PFCS"
no 'vm_helpers_current：VM 读不到 pf-channel（null）→ 停' vm_helpers_current "$T/helpers/vm.json"
ok 'preflight 的 vm_ready 与 publish-vm（rsync 之前）都用 vm_helpers_current 核对 helper' bash -c '
  grep -q "vm_helpers_current \"\$tmp/vm.json\"" "$1" &&
  h=$(grep -n "vm_helpers_current \"\$CW/vm-before.json\"" "$2" | cut -d: -f1) && up=$(grep -n "^pub_rsync " "$2" | cut -d: -f1) &&
  [[ -n $h && -n $up ]] && (( h < up ))' _ "$LIB/steps/preflight.sh" "$LIB/steps/publish-vm.sh"
# publish-vm's room check (v1 §4.2, b6): the VM keeps at least 2 x the upload + 1 GiB free (the upload lands in
# incoming/, promote links it into place; the margin for the ledger, pointers and Caddy's logs).
mkdir -p "$T/room/upload/files"
head -c 1000 /dev/zero > "$T/room/upload/files/a"; head -c 24 /dev/zero > "$T/room/upload/PROMOTE.json"
room_status() { printf '{"disk_used_pct": 40, "disk_free_bytes": %s}\n' "$1" > "$T/room/vm.json"; }
room_status $((2 * 1024 + 1024 * 1024 * 1024))
ok 'vm_room：剩余正好 2×上传量＋1 GiB → 够' vm_room "$T/room/vm.json" "$T/room/upload"
room_status $((2 * 1024 + 1024 * 1024 * 1024 - 1))
no 'vm_room：少 1 字节 → 不够' vm_room "$T/room/vm.json" "$T/room/upload"
eq 'vm_room：不够时说剩余、上传量、需要多少与怎么办' \
  "VM 剩余 1073743871 B，本次上传 1024 B，需要 ≥ 2×上传量＋1 GiB = 1073743872 B：先 prune-vm 修剪或扩容 VM 磁盘" \
  bash -c '. "$1"; vm_room "$2" "$3" 2>&1' _ "$LIB/common.sh" "$T/room/vm.json" "$T/room/upload"
printf '{"disk_used_pct": 40}\n' > "$T/room/vm.json"
no 'vm_room：VM 的 status 没有 disk_free_bytes（旧 pf-channel）→ 不够' vm_room "$T/room/vm.json" "$T/room/upload"
ok 'publish-vm：rsync 之前核对 VM 容量（vm_room vm-before.json 与本次 upload）' bash -c '
  room=$(grep -n "vm_room \"\$CW/vm-before.json\" \"\$CW/upload\"" "$1" | cut -d: -f1); up=$(grep -n "^pub_rsync " "$1" | cut -d: -f1)
  [[ -n $room && -n $up ]] && (( room < up ))' _ "$LIB/steps/publish-vm.sh"
eq 'Bundle requires.base 仍是 1（level-1 主机照常收到）' 1 echo "$BUNDLE_REQUIRES_BASE"
eq '镜像 level 4（dev.31：build-essential）、stage0 2、9 道镜像门禁' '4 2 9' echo "$BASE_LEVEL $STAGE0 $IMAGE_GATES"
eq 'IMAGE_GATES 就是 test-in-image.sh --host 的门禁道数（脚本里 gate 调用的行数）' "$IMAGE_GATES" \
  grep -c '^  gate ' "$APPS/workstation/kiri/base/test-in-image.sh"
ok 'package（dry-run）：--requires-base 1 --stage0 2 --security false，不再产出 release.json' bash -c '
  out=$(DRY=1 MODE=bundle DIST_CHANNEL=dev DIST_KEY_NAME=dev DIST_PUBKEY=$2 DIST_KEY=$3 W=/w L=/l VERSION=0.3.0-dev.27 TAG=dev27 PFX=x PUBLISHED=2026-12-03T00:00:00Z \
    bash "$1/steps/package.sh" 2>&1); [[ $out == *"--requires-base 1 --stage0 2 --security false"* && $out == *"--aihub-sha256 "*amd64/aihub* && $out != *pf-sha256* ]]' _ "$LIB" "$PUBKEY" "$T/test-private.pem"
ok 'bundle-check：拒绝 release.json，核对 stage0 与 security' bash -c 'grep -q "有 release.json" "$1" && grep -q ".stage0, .security" "$1"' _ "$LIB/steps/bundle-check.sh"
# The migration files bundle-check requires in the snapshot are exactly the ones package.mjs requires to pack a Bundle
# (MIGRATE_REQUIRED; skills/import-v02/ ships under station/skills/, the rest under station/migrate-v02/). The "-"
# keeps package.mjs's own main guard (process.argv[1]) from taking the import for a run.
ok 'bundle-check：迁移工具必需文件与 package.mjs 的 MIGRATE_REQUIRED 一致（含 export-guide.json）' bash -c '
  want=$(node --input-type=module -e "const { MIGRATE_REQUIRED } = await import(process.argv[2]);
    console.log(MIGRATE_REQUIRED.map(f => f.startsWith(\"skills/import-v02/\") ? f : \"migrate-v02/\" + f).sort().join(\" \"))" - "$2") || exit 1
  got=$(sed -n "/^for f in migrate-v02\//,/; do\$/p" "$1" | tr -s " ;\\\\\n" "\n" | grep -E "^(migrate-v02|skills)/" | LC_ALL=C sort | tr "\n" " ")
  [[ ${got% } == "$want" && $want == *migrate-v02/export-guide.json* ]] || { echo "bundle-check: ${got% }"; echo "package.mjs: $want"; exit 1; }' \
  _ "$LIB/steps/bundle-check.sh" "$APPS/workstation/bundle/package.mjs"
# CONTRACT 附录 D: the station is the esbuild bundle package.mjs builds, the AIHub the pf artifact's; bundle-check builds
# the station again from the snapshot with bin/pf's stamp and compares bytes.
ok 'bundle-check：station.mjs/hub-key.mjs 与快照重建的比、aihub 与制品比、src.ts 是占位、station 里没有 service 的 .ts' bash -c '
  grep -q "build-station.mjs\" --out" "$1" && grep -q "station/aihub/aihub\" \"\$W/pf-artifact/\$arch/aihub\"" "$1" &&
  grep -q "bundle/station-src.ts\" || die" "$1" && grep -q "service 的 TypeScript 应在 station.mjs 里" "$1"' _ "$LIB/steps/bundle-check.sh"
mkdir -p "$T/digest"
printf '%s  arm64/pf\n%s  amd64/pf\n%s  arm64/aihub\n%s  amd64/aihub\n' "$(printf a%.0s {1..64})" "$(printf a%.0s {1..64})" \
  "$(printf b%.0s {1..64})" "$(printf c%.0s {1..64})" > "$T/digest/SHA256SUMS"
eq 'aihub_digest：SHA256SUMS 里 <arch>/aihub 的那一行' "$(printf c%.0s {1..64})" aihub_digest "$T/digest" amd64
ok 'preflight、gates、package、bundle-check、handoff、dev-release.sh 不再有 dev2 的分支、老运行时判断与 W/release/dev2' bash -c '
  ! grep -nE "dev2_open|dev2_takes_bundle|assert_newer_than_channel|publish-legacy|release/\\\$CHANNEL|-n \\\$DEV2_FROZEN" "$@"' \
  _ "$LIB/steps/preflight.sh" "$LIB/steps/gates.sh" "$LIB/steps/package.sh" "$LIB/steps/handoff.sh" "$LIB/steps/bundle-check.sh" "$KIT/dev-release.sh"
preflight_dry() {   # preflight_dry DATA_DIR [MODE [MIRROR [VERSION]]]: use the synthetic release context
  sed -e "s#^PF_RELEASE_DATA_DIR=.*#PF_RELEASE_DATA_DIR=$1#" -e "s#^PF_RELEASE_PUBLIC_KEY=.*#PF_RELEASE_PUBLIC_KEY=$T/test-public.pem#" \
    -e "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=${3:-$T/no-mirror}#" "$T/release.env" > "$T/pf-dry.env" && chmod 600 "$T/pf-dry.env"
  env PF_RELEASE_CONFIG="$T/pf-dry.env" DRY=1 MODE="${2:-bundle}" VERSION="${4:-0.3.0-dev.29}" TAG=dev29 PFX=x W=/w L=/l DIST_CHANNEL="${DIST_CHANNEL:-dev}" \
    bash "$LIB/steps/preflight.sh" 2>&1
}
# The old channel is retired (polyforge#337): its server pf286-dev-bundle-http and PF_RELEASE_LEGACY_ORIGIN are not on the
# release machine any more. No step needs the server running, reads its files (DATA_DIR/public) or asks it online; the
# distribution channel's checks (DL_ORIGIN, the VM, the mirror) stay; the cleanup guard still never touches the server.
mkdir -p "$T/pf-data"
ok 'preflight（dry-run）：数据目录没有 public/（旧频道）→ 不判 /bundle/dev、dev2，不说在线核对与频道快照；分发频道照判' bash -c '
  [[ $1 != *"/bundle/"* && $1 != *"在线核对"* && $1 != *"频道快照"* && $1 != *"冻结在"* &&
     $1 == *"新于频道 dev 的全部上线系列"* && $1 == *"VM（只读"*"dl 与主页证书"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$(preflight_dry "$T/pf-data")"
ok 'preflight：实跑不再在线比对旧频道（online_same、$ORIGIN）、不读 $PUBLIC、不复制 channel-before' bash -c '
  ! grep -nF -e online_same -e "\$ORIGIN" -e "\$PUBLIC" -e channel-before -e "\$CHANNEL" "$1"' _ "$LIB/steps/preflight.sh"
preflight_order() (
  local version=$1 live=$2 mirror
  mirror=$(mktemp -d "$T/pf-order.XXXXXX") || return
  local root=$mirror/root
  root=$root/dl/channels/test/mac
  mkdir -p "$root" || return
  jq -cn --arg v "$live" '{schema:2,kind:"mac-app",channel:"test",version:$v,published:"2026-12-02T00:00:00Z"}' > "$mirror/payload.json" || return
  node "$APPS/workstation/channel/envelope.mjs" sign --name test "$mirror/payload.json" "$root/manifest.json" < "$T/test-private.pem" > /dev/null || return
  local report
  report=$(DIST_CHANNEL=test preflight_dry "$T/pf-data" bundle "$mirror" "$version")
  grep -F "新于频道 test 的全部上线系列" <<< "$report"
)
ok 'preflight：RC.10 新于 RC.9；RC.9 不比 RC.10 新；同号也拒绝' bash -c '
  [[ $1 == *"✓ 版本 0.3.0-rc.10 新于"* && $2 == *"✗ 版本 0.3.0-rc.9 新于"* && $3 == *"✗ 版本 0.3.0-rc.9 新于"* ]] || { printf "%s\n" "$@"; exit 1; }' \
  _ "$(preflight_order 0.3.0-rc.10 0.3.0-rc.9)" "$(preflight_order 0.3.0-rc.9 0.3.0-rc.10)" "$(preflight_order 0.3.0-rc.9 0.3.0-rc.9)"
ok 'preflight：RC 新于同锚开发号，开发号不新于它的 RC；开发号属于本线' bash -c '
  [[ $1 == *"✓ 版本 0.3.0-rc.4 新于"* && $2 == *"✗ 版本 0.3.0-rc.4.dev.2 新于"* ]] || { printf "%s\n" "$1" "$2"; exit 1; }
  . "$3"; version_in_line 0.3.0-rc.4.dev.2' \
  _ "$(preflight_order 0.3.0-rc.4 0.3.0-rc.4.dev.2)" "$(preflight_order 0.3.0-rc.4.dev.2 0.3.0-rc.4)" "$LIB/common.sh"
mkdir -p "$T/okdocker" "$T/bl-w" "$T/bl-l"
printf '#!/bin/sh\necho "docker $*" >> "%s/okdocker-calls"\nexit 0\n' "$T" > "$T/okdocker/docker"
chmod +x "$T/okdocker/docker"
ok 'baseline：本机没有 pf286-dev-bundle-http（Docker 里什么都没有）也照常记录基线' env PATH="$T/okdocker:$PATH" DRY=0 MODE=bundle \
  VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$T/bl-w" L="$T/bl-l" bash "$LIB/steps/baseline.sh"
ok 'common.sh：旧频道的变量与断言都已删除，只留清理守卫认的 pf286-dev-bundle-http' bash -c '. "$1"
  for v in ORIGIN CHANNEL PUBLIC CADDYFILE DEV_FROZEN DEV2_FROZEN; do [[ ! -v $v ]] || { echo "还在：$v"; exit 1; }; done
  for fn in assert_dev_frozen assert_dev2_frozen; do ! declare -F "$fn" > /dev/null || { echo "还在：$fn"; exit 1; }; done
  [[ $BUNDLE_HTTP == pf286-dev-bundle-http ]]' _ "$LIB/common.sh"
# MACSPLIT (dev.31): no run archives the Mac export as ARTIFACTS/image/<v>/arm64 any more (the app carries no image; an
# app run pairs with the channel's live base/arm64), so preflight no longer asks for it and the helper naming it is gone.
ok 'preflight（dry-run，app）：不再要上次镜像发布的 Mac 镜像存档 ARTIFACTS/image/<v>/arm64（MACSPLIT）' bash -c '
  [[ $1 == *"运行 app 0.3.0-dev.29"* && $1 != *"Mac 镜像存档"* && $1 != *"/image/"*"/arm64"* ]]' _ "$(preflight_dry "$T/pf-data" app)"
no 'common.sh：mac_base_dir 已删（唯一的读者 preflight 的 mac_archive_ok 随 MACSPLIT 删掉）' declare -F mac_base_dir
# A2: image/full build and test arm64 images under QEMU; binfmt's qemu-aarch64 registration is lost when the Docker
# host reboots (dev.29's release stalled on it), so preflight runs `uname -m` in an arm64 container of the recorded
# arm64 host image first. A fake docker (a function) answers like a working, a lost and a broken emulation.
probe() {   # probe ANSWER RC: arm64_runs IMAGE with a docker that logs its arguments, prints ANSWER and exits RC
  bash -c '. "$1"; a=$2 r=$3 f=$4; docker() { printf "%s\n" "$*" > "$f"; printf "%s\n" "$a"; return "$r"; }; PFX=pf286-dev31-; arm64_runs img:arm64' \
    _ "$LIB/common.sh" "$1" "$2" "$T/probe-args"
}
ok 'arm64_runs：arm64 容器里 uname -m = aarch64 → 通过' probe aarch64 0
ok 'arm64_runs：按 linux/arm64 起记录的镜像（--rm、无网络、本次前缀的名字），入口换成 uname -m' bash -c '
  [[ $(cat "$1") == "run --rm --name pf286-dev31-arm64-probe --network none --platform linux/arm64 --entrypoint uname img:arm64 -m" ]]' _ "$T/probe-args"
no 'arm64_runs：uname -m 是 x86_64（模拟没生效）→ 停' probe x86_64 0
ok 'arm64_runs：停下时说出 uname -m 的结果、binfmt 重启后会丢、怎么重新注册' bash -c '
  out=$(. "$1"; docker() { echo x86_64; }; PFX=x-; arm64_runs img 2>&1); [[ $out == *"x86_64"*"aarch64"* && $out == *binfmt* &&
    $out == *"docker run --privileged --rm tonistiigi/binfmt --install arm64"* ]]' _ "$LIB/common.sh"
no 'arm64_runs：容器起不来（exec format error）→ 停' probe 'exec /usr/bin/uname: exec format error' 1
# polyforge#302 review 1: bundle's aihub step builds with buildx and runs arm64 containers under QEMU too, so every plan
# with that step checks both before anything else runs (one predicate for the dry-run notes and the real verdicts).
eq 'builds_with_qemu：bundle、full、image 要（aihub 步或镜像），app 不要' 'bundle:y full:y image:y app:n' \
  bash -c '. "$1"; for m in bundle full image app; do printf "%s:%s " "$m" "$(builds_with_qemu "$m" && echo y || echo n)"; done | sed "s/ $//"' _ "$LIB/common.sh"
ok 'preflight：实跑的 arm64 运行探针与 docker buildx 都按 builds_with_qemu（bundle 也查）' bash -c '
  grep -q "^! builds_with_qemu \"\$MODE\" || verdict \"arm64 容器能运行" "$1" && grep -q "^! builds_with_qemu \"\$MODE\" || verdict .docker buildx 可用. docker buildx version" "$1" &&
  ! grep -q "^! builds_images \"\$MODE\" || verdict \"arm64" "$1"' _ "$LIB/steps/preflight.sh"
ok 'preflight（dry-run，bundle）：说明 arm64 运行探针与 docker buildx（aihub 步要）' bash -c '
  [[ $1 == *"arm64 运行探针"*"uname -m"* && $1 == *"docker buildx 可用"* ]]' _ "$(preflight_dry "$T/pf-data" bundle)"
ok 'preflight（dry-run，app）：不构建，不查 arm64 运行探针与 buildx，也不说 full 的镜像 tag' bash -c '
  [[ $1 != *"arm64 运行探针"* && $1 != *"docker buildx"* && $1 != *"full："* ]]' _ "$(preflight_dry "$T/pf-data" app)"
# review suggestion 4: a deploy package whose deploy.sh has no server mode would publish aihub series the Mac app's
# 「升级…」 cannot install; preflight refuses it for a plan with the aihub step, aihub_kit again (aihub_deploy_ready).
ok 'preflight：有 aihub 步的计划核对快照 deploy.sh 的服务器模式（aihub_deploy_ready）' bash -c '
  grep -q "^! in_plan \"\$MODE\" aihub || verdict .*aihub_deploy_ready \"\$REPO/.polyforge/deploy.sh\"" "$1"' _ "$LIB/steps/preflight.sh"
ok 'preflight：image/full 实跑时在 Docker 检查之后跑 arm64 运行探针（记录的 arm64 起点镜像）；dry-run 说明它' bash -c '
  d=$(grep -n "verdict .Docker 可用" "$1" | cut -d: -f1); p=$(grep -n "arm64_runs \"\$FULL_IMAGE_arm64\"" "$1" | cut -d: -f1)
  [[ -n $d && -n $p ]] && (( d < p )) && [[ $2 == *"arm64 运行探针"*"uname -m"*"aarch64"* ]]' _ "$LIB/steps/preflight.sh" "$(preflight_dry "$T/pf-data" image)"
# ... it asks for the channel's live base/arm64 instead (live_mac_base, the checkout's envelope.mjs: no freeze yet). The
# kit's pinned DEV_KEY_ID is not the throwaway key's, so here only the refusals: no pointer, and a pointer that does
# not verify (envelope.mjs found and run, not a missing module).
ok 'preflight（dry-run，app）：频道还没有 base/arm64 → ✗，说先发一次 image 或 full' bash -c '
  [[ $1 == *"✗ 频道 dev 有验过签的 base/arm64"*"还没有 arm64 base（先发一次 image 或 full）"* ]]' _ "$(preflight_dry "$T/pf-data" app)"
PFM=$T/pf-mirror/root   # the mirror's pf-channel root (common.sh MIRROR_ROOT of PF_RELEASE_MIRROR=$T/pf-mirror)
mkdir -p "$PFM/dl/channels/dev/base/arm64"
jq -cn '{schema: 2, kind: "base", channel: "dev", version: "0.3.0-dev.30", published: "2026-12-05T00:00:00Z", platform: "linux/arm64",
  level: 3, stage0: 2, imageId: "sha256:\("a" * 64)", file: "polyforge-base-0.3.0-dev.30-arm64.tar.zst", size: 1, sha256: ("b" * 64)}' > "$T/pf-mirror/payload.json"
node "$APPS/workstation/channel/envelope.mjs" sign --name dev "$T/pf-mirror/payload.json" "$PFM/dl/channels/dev/base/arm64/manifest.json" < "$T/test-private.pem" > /dev/null
ok 'preflight（dry-run，app）：base/arm64 的签名不是 dev 钉住的 key id → ✗ 验签失败（用的是 checkout 的 envelope.mjs）' bash -c '
  [[ $1 == *"✗ 频道 dev 有验过签的 base/arm64"*"验签失败"* && $1 != *"Cannot find module"* && $1 != *"/w/source/"* ]]' _ "$(preflight_dry "$T/pf-data" app "$T/pf-mirror")"
ok 'step_title mac：应用不带镜像，配对频道的 base/arm64；不再说存档' bash -c '[[ $1 == *"不带"*"镜像"* && $1 == *"base/arm64"* && $1 != *"存档"* && $1 != *export-base* ]]' _ "$(step_title mac)"
# A session Pi Web 0.1.14 started carries NODE_ENV=production (npm ci then skips devDependencies): the two entry points
# drop it before their first command — a readlink that records its environment comes first on PATH.
mkdir -p "$T/envbin"
printf '#!/bin/sh\nenv > "%s/entry-env"\numask > "%s/entry-umask"\nexec /usr/bin/readlink "$@"\n' "$T" "$T" > "$T/envbin/readlink"
chmod +x "$T/envbin/readlink"
entry_env_clean() {   # entry_env_clean SCRIPT ARGS...: the script's first command saw no NODE_ENV
  rm -f "$T/entry-env"
  NODE_ENV=production PATH=$T/envbin:$PATH bash "$@" > /dev/null 2>&1
  [[ -s $T/entry-env ]] && ! grep -q '^NODE_ENV=' "$T/entry-env"
}
ok 'dev-release.sh：NODE_ENV=production 进不了它的第一个命令' entry_env_clean "$KIT/dev-release.sh"
ok 'precheck.sh：NODE_ENV=production 进不了它的第一个命令' entry_env_clean "$KIT/precheck.sh" --help
# A kit that inherited the host shell's umask 077 made verify's fixtures (test-unit, service-test, site-test), the Mac
# ZIP and the AIHub image 0700/0600 where the gates (umask 022) had 0755/0644. The umask is the repository's
# declaration (env_umask, lib/env-settings.sh), applied before common.sh is read (the readlink that finds common.sh is
# the last one the stub records).
for e in dev-release.sh precheck.sh; do
  ok "$e：调用者 umask 077，读入 common.sh 起就是仓库声明的 umask 022" bash -c '
    rm -f "$2/entry-umask"; umask 077; PATH=$2/envbin:$PATH bash "$1" --help > /dev/null 2>&1; [[ $(cat "$2/entry-umask") == 0022 ]]' _ "$KIT/$e" "$T"
done
eq 'env-settings.sh 的 umask 就是 verify-scope.conf 的 env_umask（门禁与发布共用这一份）' \
  "$(printf '%04o' "$((8#$(bash "$REPO/workflows/_shared/scripts/env-fingerprint" --setting umask "$REPO")))")" \
  bash -c 'umask 077; . "$1"; umask' _ "$LIB/env-settings.sh"
ok 'dev-release.sh、precheck.sh 不再自己写死 umask（只从 env-settings.sh 取）' bash -c '! grep -nE "^[[:space:]]*umask [0-7]" "$1" "$2"' _ "$KIT/dev-release.sh" "$KIT/precheck.sh"
ES=$T/es
mkdir -p "$ES/tools/release/lib" "$ES/workflows/_shared/scripts" "$ES/.polyforge"
cp "$LIB/env-settings.sh" "$ES/tools/release/lib/" && cp "$REPO/workflows/_shared/scripts/env-fingerprint" "$ES/workflows/_shared/scripts/"
echo 'stack=none' > "$ES/.polyforge/verify-scope.conf"
no 'env-settings.sh：仓库没有声明 env_umask → 停下（不按调用者的 umask 跑）' bash -c '. "$1"' _ "$ES/tools/release/lib/env-settings.sh"
echo 'env_umask=99' > "$ES/.polyforge/verify-scope.conf"
no 'env-settings.sh：声明写错 → 停下' bash -c '. "$1"' _ "$ES/tools/release/lib/env-settings.sh"
for m in bundle app image full; do
  SD=$(DRY=1 MODE=$m DIST_CHANNEL=dev DIST_KEY_NAME=dev DIST_PUBKEY=$T/test-public.pem DIST_KEY=$T/test-private.pem W=/w L=/l \
    VERSION=0.3.0-dev.27 TAG=dev27 PFX=x SECURITY=false bash "$LIB/steps/stage.sh" 2>&1)
  case $m in
    bundle) ok 'stage（dry-run，bundle）：只有 Bundle 信封，不发 APK' bash -c '[[ $1 == *"bundle-envelope ×2"*"aihub ×2（存档＋部署包）"* && $1 != *"mac-app"* && $1 == *"不发客户端"* ]]' _ "$SD" ;;
    app) ok 'stage（dry-run，app）：mac-app 与 APK，没有 Bundle 信封' bash -c '[[ $1 == *"mac-app"* && $1 != *"bundle-envelope"* && $1 != *"aihub ×2"* && $1 == *"android.json"* ]]' _ "$SD" ;;
    image) ok 'stage（dry-run，image）：base ×2（amd64、arm64）、installer、mac-app，带 stage0 与 security' bash -c '[[ $1 == *"base ×2（amd64、arm64）、deps"*"installer"* && $1 == *"mac-app"* && $1 == *"stage0 2、security false"* && $1 != *"aihub ×2"* && $1 == *"不发客户端"* ]]' _ "$SD" ;;
    full) ok 'stage（dry-run，full）：全部' bash -c '[[ $1 == *"bundle-envelope ×2"*"aihub ×2（存档＋部署包）"*"base ×2（amd64、arm64）、deps"*"mac-app"* && $1 == *"android.json"* ]]' _ "$SD" ;;
  esac
done
ok 'stage：base 信封不再有 seedBundle，有 stage0 与 security；installer、mac 也有' bash -c '
  ! grep -q "seedBundle: \$" "$1" && grep -q "stage0: \$s0, security: \$sec" "$1" && grep -q "base: (\$m\[0\].base + {stage0: \$s0})" "$1" &&
  grep -q "stage0: (\$b\[0\].stage0 // 1), security: \$sec" "$1"' _ "$LIB/steps/stage.sh"
ok 'stage（MACSPLIT）：两个 base 条目各写 arch，arm64 的来自 W/host 的 arm64 导出；mac-app 的镜像字段来自 W/mac-base.json' bash -c '
  grep -q "kind: \"base\", arch: \"amd64\"" "$1" && grep -q "kind: \"base\", arch: \"arm64\"" "$1" &&
  grep -q "arm=\$W/host/polyforge-base-\$VERSION-arm64\$" "$1" && grep -q "\$arm.tar.zst" "$1" && grep -q "macbase=\$W/mac-base.json" "$1" && ! grep -q "kiri-base" "$1"' _ "$LIB/steps/stage.sh"
SB=$(DRY=1 MODE=bundle DIST_CHANNEL=dev W=/w L=/l VERSION=0.3.0-dev.27 TAG=dev27 PFX=x FULL_IMAGE_amd64=img:seedless bash "$LIB/steps/smoke-bundle.sh" 2>&1)
ok 'smoke-bundle（dry-run）：M 镜像带 --seed-version，真实信封、真 dev key id、本地频道副本' bash -c '
  [[ $1 == *"msmoke.py channel-upgrade"*"--image $2"*"--release /w/bundle/amd64"*"--key-id $3"*"--version 0.3.0-dev.27 --seed-version $4"* ]]' _ "$SB" "$M_IMAGE_amd64" "$DEV_KEY_ID" "$M_VERSION"
# The external mode's team AIHub is the last one a v0.2.4 workstation still works with, declared and pinned in common.sh
# (an environment override swaps it without editing a script); run.sh itself has no default.
mige_dry() { DRY=1 MODE=bundle DIST_CHANNEL=dev W=/w L=/l VERSION=0.3.0-dev.27 TAG=dev27 PFX=x "$@" bash "$LIB/steps/migrate-e2e.sh" 2>&1; }
ok 'migrate-e2e（dry-run）：外部模式的团队 AIHub 镜像由发版工具传入（common.sh 的钉值）' bash -c '
  [[ $1 == *"--team-hub-image $2 "* && $2 == *":v0.3.0-rc.1" ]] || { printf "%s\n" "$1"; exit 1; }' _ "$(mige_dry env)" "${MIGE_TEAM_HUB_IMAGE:-}"
ok 'migrate-e2e（dry-run）：RELEASE_MIGE_TEAM_HUB_IMAGE 换镜像不改脚本' bash -c '
  [[ $1 == *"--team-hub-image example.invalid/hub:other "* ]] || { printf "%s\n" "$1"; exit 1; }' _ \
  "$(mige_dry env RELEASE_MIGE_TEAM_HUB_IMAGE=example.invalid/hub:other RELEASE_MIGE_TEAM_HUB_IMAGE_ID=sha256:0)"
eq 'migrate-e2e run.sh：选了 external 却没给 --team-hub-image → 退出 2' 2 bash -c '
  bash "$1" --g-repo "$2/no-repo" --work "$2/mige-noimage" --only external > "$2/mige-noimage.err" 2>&1; echo $?' _ \
  "$REPO/apps/workstation/migrate-v02/e2e/run.sh" "$T"
ok 'migrate-e2e run.sh：退出 2 时说明要 --team-hub-image，且没建工作目录' bash -c '
  grep -q -- "--team-hub-image" "$1/mige-noimage.err" && [[ ! -e $1/mige-noimage ]]' _ "$T"
ok 'mige_hub_image_ok：镜像在本机且 ID 是钉值' bash -c '. "$1"; docker() { echo "$MIGE_TEAM_HUB_IMAGE_ID"; }; mige_hub_image_ok' _ "$LIB/common.sh"
ok 'mige_hub_image_ok：ID 不同 → 失败并说出镜像、钉值与覆盖用的变量' bash -c '. "$1"; docker() { echo sha256:other; }
  out=$(mige_hub_image_ok) && exit 1; [[ $out == *"$MIGE_TEAM_HUB_IMAGE"*"$MIGE_TEAM_HUB_IMAGE_ID"*RELEASE_MIGE_TEAM_HUB_IMAGE_ID* ]]' _ "$LIB/common.sh"
ok 'mige_hub_image_ok：镜像不在 → 失败' bash -c '. "$1"; docker() { return 1; }; ! mige_hub_image_ok > /dev/null' _ "$LIB/common.sh"
ok 'preflight 与 migrate-e2e 都核对团队 AIHub 镜像（计划里有 migrate-e2e 时）' bash -c '
  grep -q "in_plan \"\$MODE\" migrate-e2e || verdict .*mige_hub_image_ok" "$1/steps/preflight.sh" && grep -q "mige_hub_image_ok" "$1/steps/migrate-e2e.sh"' _ "$LIB"
# A rehearsal signs with a throwaway key on the test channel, so the M image's seed (dev key, dev channel) cannot verify
# there: the m case runs on a derived image whose seed is re-signed with the run's key. A release never re-signs.
ok 'smoke-bundle（dry-run，发布）：m 例不重签种子，不读私钥' bash -c '[[ $1 != *"--resign-seed"* && $1 != *"< "* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$SB"
SBR=$(DRY=1 MODE=bundle REHEARSAL=1 W=/w L=/l VERSION=0.3.0-dev.27 TAG=rh-dev27 PFX=x FULL_IMAGE_amd64=img:seedless bash "$LIB/steps/smoke-bundle.sh" 2>&1)
ok 'smoke-bundle（dry-run，演练）：m 例带 --resign-seed，一次性私钥只走 stdin；seedless 例不带' bash -c '
  m=$(grep -F -- "--prefix xsb-m " <<< "$1"); s=$(grep -F -- "--prefix xsb-seedless " <<< "$1")
  [[ $m == *"--resign-seed"*"< /w/rehearsal-key/private.pem > /l/smoke-bundle-m.log"* && $m == *"--channel test"* &&
     -n $s && $s != *"--resign-seed"* && $s != *"< /w/"* ]] || { printf "%s\n" "$1"; exit 1; }' _ "$SBR"
RS=$T/resign
mkdir -p "$RS"
openssl genpkey -algorithm ed25519 -out "$RS/dev.pem" 2> /dev/null
printf '{"schema":2,"kind":"bundle","channel":"dev","version":"0.3.0-dev.26","platform":"linux/amd64","published":"2026-12-02T18:51:29Z","requires":{"base":1},"components":[]}' > "$RS/payload"
node "$APPS/workstation/channel/envelope.mjs" sign --name dev "$RS/payload" "$RS/env" < "$RS/dev.pem" > /dev/null
jq -c '{schema: 1, envelope: .}' "$RS/env" > "$RS/seed.json"
RS_ID=$(node "$APPS/workstation/channel/envelope.mjs" key-id --name test --public-key "$T/test-public.pem")
resign() {   # resign CHANNEL KEY_ID OUT: msmoke.resign_seed_file on RS/seed.json with the test key on stdin
  (cd "$LIB/smoke" && python3 -I -c 'import sys; sys.path.insert(0, "."); from msmoke import resign_seed_file
resign_seed_file(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.stdin.buffer)' "$APPS" "$RS/seed.json" "$3" "$1" "$2" < "$T/test-private.pem")
}
ok 'msmoke resign_seed_file：用一次性私钥（stdin）重签 test 频道的种子' resign test "$RS_ID" "$RS/out.json"
ok 'msmoke resign_seed_file：输出仍是 {schema:1, envelope}，验签通过且其余字段不变' bash -c '
  jq -e ".schema == 1 and (.envelope | keys) == [\"key\",\"payload\",\"signature\"]" "$2/out.json" > /dev/null &&
  jq .envelope "$2/out.json" > "$2/out-env" &&
  node "$1/workstation/channel/envelope.mjs" verify --public-key "$3" --key-id "$4" --channel test --version 0.3.0-dev.26 "$2/out-env" > "$2/out-payload" &&
  [[ $(jq -c "del(.channel)" "$2/out-payload") == $(jq -c "del(.channel)" "$2/payload") ]]' _ "$APPS" "$RS" "$T/test-public.pem" "$RS_ID"
resign_refused() { ! resign "$@" > /dev/null 2>&1 && [[ ! -e $3 ]]; }   # resign_refused CHANNEL KEY_ID OUT: refused, OUT not written
for ch in release rc dev; do
  ok "msmoke resign_seed_file：公开频道 $ch 拒绝重签，不写输出" resign_refused "$ch" "$RS_ID" "$RS/out-$ch.json"
done
ok 'msmoke resign_seed_file：key id 与 stdin 的私钥对不上 → 拒绝，不写输出' resign_refused test test-0000000000000000 "$RS/out-id.json"
ok 'smoke-local 与 drill：legacy 起点是 LEGACY_*（dev.25），不是上次 full' bash -c '
  grep -q -- "--old-image \"\$LEGACY_IMAGE_amd64\"" "$1/steps/smoke-local.sh" && grep -q -- "--old-image \"\$LEGACY_IMAGE_arm64\"" "$1/steps/drill.sh" &&
  ! grep -q "FULL_IMAGE_" "$1/steps/smoke-local.sh" "$1/steps/drill.sh"' _ "$LIB"
ok 'msmoke.py：语法；channel-upgrade 模式；不再构建 badseed 镜像' bash -c '
  python3 -m py_compile "$1/smoke/msmoke.py" && grep -q "channel-upgrade" "$1/smoke/msmoke.py" && ! grep -q "badseedImage" "$1/smoke/msmoke.py"' _ "$LIB"
ok 'msmoke serve：原子切换测试频道当前版本' bash -c '
  d=$2/srvt/channels/test/bundle/amd64; mkdir -p "$d"; echo one > "$d/manifest-1.json"; echo two > "$d/manifest-2.json"
  cd "$1/smoke" && python3 -I -c "import sys; sys.path.insert(0, \".\"); from msmoke import serve; serve(sys.argv[1], \"amd64\", \"2\")" "$2/srvt" > /dev/null &&
  [[ $(cat "$d/manifest.json") == two ]] && [[ -z $(find "$d" -name ".manifest-*") ]]' _ "$LIB" "$T"
BC=$T/bc-root/dl/channels/dev
mkdir -p "$BC/bundle/amd64" "$BC/blobs/sha256"
printf 'station zip' > "$T/bc-station.zip"
BSHA=$(sha256sum "$T/bc-station.zip" | cut -d ' ' -f1)
cp "$T/bc-station.zip" "$BC/blobs/sha256/$BSHA"
jq -cn --arg s "$BSHA" '{schema: 2, kind: "bundle", channel: "dev", version: "0.3.0-dev.26", published: "2026-12-03T00:00:00Z",
  components: [{name: "station", sha256: $s}]}' > "$T/bc-payload.json"
node "$APPS/workstation/channel/envelope.mjs" sign --name dev "$T/bc-payload.json" "$BC/bundle/amd64/manifest.json" < "$T/test-private.pem" > /dev/null
ok 'bundle_component：验签后给出 blob 路径（app 计划用频道上线 Bundle）' bash -c '
  . "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" dev); [[ $(bundle_component "$2" dev amd64 station) == "$2/dl/channels/dev/blobs/sha256/$4" ]]' _ "$LIB/common.sh" "$T/bc-root" "$T/test-public.pem" "$BSHA"
no 'bundle_component：换了公钥 → 拒绝' bash -c '. "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" other); bundle_component "$2" dev amd64 station' _ "$LIB/common.sh" "$T/bc-root" "$T/test-public.pem"
printf 'tampered' > "$BC/blobs/sha256/$BSHA"
no 'bundle_component：blob 被改 → 拒绝' bash -c '. "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" dev); bundle_component "$2" dev amd64 station' _ "$LIB/common.sh" "$T/bc-root" "$T/test-public.pem"
eq 'key_id：公钥的 dev key id 是镜像钉住的那个' "$DEV_KEY_ID" key_id "$PUBKEY" dev
WC=$T/channel.json
write_channel_json "$WC" dev "$PUBKEY" "$DL_ORIGIN"
eq 'write_channel_json：新格式五键，root /channels/dev，keyId' "channel,origins,root,keyId,publicKeyPem /channels/dev $DEV_KEY_ID" \
  jq -r '"\(keys_unsorted | join(",")) \(.root) \(.keyId)"' "$WC"
ok 'write_channel_json：envelope.mjs 认可 keyId 属于该公钥（package-installer.sh 的同一检查）' node --input-type=module -e '
  const { keyIdFor } = await import(process.argv[2]); const c = JSON.parse((await import("node:fs")).readFileSync(process.argv[3], "utf8"));
  if (keyIdFor(c.publicKeyPem, "dev") !== c.keyId) process.exit(1);' _ "$APPS/workstation/channel/envelope.mjs" "$WC"
write_channel_json "$T/channel-rc.json" rc "$PUBKEY" "$DL_ORIGIN"
eq 'write_channel_json：rc 频道 root /channels/rc，keyId 仍是 dev 的那一个' "rc /channels/rc $DEV_KEY_ID" jq -r '"\(.channel) \(.root) \(.keyId)"' "$T/channel-rc.json"
eq 'smoke-local 的脚本' 'smoke-local.sh' step_script smoke-local
for s in "${FP[@]}"; do
  read -r -a sc <<< "$(step_script "$s")"
  ok "步骤脚本存在：$s" test -f "$LIB/steps/${sc[0]}"
  ok "步骤有标题：$s" test "$(step_title "$s")" != '?'
done

# ---------------------------------------------------------------- 对外访问's Headscale e2e (smoke-local, mode tailscale)
ok 'tailscale-e2e.py 自检（纯函数：注册链接、AllowFunnel、SSE 帧、脱敏、Headscale 配置）' \
  python3 -I "$LIB/smoke/tailscale-e2e.py" --self-test
ok 'msmoke.py 可编译' python3 -I -m py_compile "$LIB/smoke/msmoke.py"
SL=$(DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l FULL_IMAGE_amd64=old:amd64 FULL_VERSION=0.3.0-dev.25 \
  bash "$LIB/steps/smoke-local.sh" 2>&1)
ok 'smoke-local（dry-run）：smoke-local.sh 从解开的安装包里跑（HTTPS 要包里的 image.json）' bash -c '
  [[ $1 == *"tar -xzf /w/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz -C /w/smoke-pkg"* &&
     $1 == *"/w/source/apps/workstation/smoke-local.sh /w/smoke-pkg/polyforge-host-installer/smoke-local.sh"* &&
     $1 == *"(cd /w/smoke-pkg/polyforge-host-installer && flock "*"bash ./smoke-local.sh --https pf286-dev26-lchan:test)"* ]]' _ "$SL"
ok 'smoke-local（dry-run）：aihub 模式（SMOKE_AIHUB=1）' bash -c '[[ $1 == *"SMOKE_AIHUB=1 bash ./smoke-local.sh pf286-dev26-lchan:test"* ]]' _ "$SL"
ok 'smoke-local（dry-run）：先 prepare 本地测试频道，再跑 upgrade、rollback-broken、legacy-adopt、revert（legacy 起点 = LEGACY_*，BANNER）' bash -c '
  [[ $1 == *"msmoke.py prepare --work /w/testchan"*"--image polyforge-workstation-kiri:286-dev26-amd64 --version 0.3.0-dev.26"* ]] || exit 1
  for m in upgrade rollback-broken legacy-adopt revert; do
    [[ $1 == *"msmoke.py $m --work /w/testchan --prefix pf286-dev26-m-$m"*"--old-image $2 --old-version $3"* ]] || exit 1; done' _ "$SL" "$LEGACY_IMAGE_amd64" "$LEGACY_VERSION"
ok 'smoke-local（dry-run）：对外访问 e2e 用测试频道与测试镜像，前缀 PFX tse2e' bash -c '
  [[ $1 == *"tailscale-e2e.py --image pf286-dev26-tchan-testkey --testchan /w/testchan"* &&
     $1 == *"--work /w/tse2e --prefix pf286-dev26-tse2e"* && $1 == *"> /l/smoke-local-tailscale.log"* ]]' _ "$SL"
ok 'smoke-local（dry-run）：e2e 的 Tailscale 镜像与 Headscale 取自 deps/tailscale-e2e' bash -c '
  [[ $1 == *"--mirror $2 --headscale $3"* ]]' _ "$SL" "$TS_E2E_MIRROR" "$TS_E2E_HEADSCALE"
ok 'smoke-local（dry-run）：http-remote 像经 sudo 那样从 1001:1001 安装，主机照样是 root' bash -c '
  [[ $1 == *"env TMPDIR=/w/tmp SMOKE_SUDO_USER=1001:1001 bash ./smoke-local.sh --http-remote "* ]]' _ "$SL"
# INTEG2 (dev.27, SEEDLESS risk 1): a seedless image's first boot downloads the Bundle from its channel.json; the installer
# modes and ssh-e2e must test THIS release's Bundle from a local test channel, never the live channel's.
ok 'smoke-local（dry-run）：安装器模式之前先 prepare 测试频道、起本地频道（本地频道镜像 PFX lchan），之后停掉，再跑 msmoke 模式' bash -c '
  prep=${1%%msmoke.py prepare*}; up=${1%%msmoke.py local-channel --work*}; first=${1%%bash ./smoke-local.sh*}
  down=${1%%msmoke.py local-channel-down*}; upgrade=${1%%msmoke.py upgrade*}
  [[ $1 == *"msmoke.py local-channel --work /w/testchan --prefix pf286-dev26-lchan --subnet $2"* &&
     $1 == *"msmoke.py local-channel-down --work /w/testchan --prefix pf286-dev26-lchan"* ]] || exit 1
  (( ${#prep} < ${#up} && ${#up} < ${#first} && ${#first} < ${#down} && ${#down} < ${#upgrade} ))' _ "$SL" "$LOCAL_CHANNEL_SUBNET"
ok 'smoke-local（dry-run）：四个安装器模式都用本地频道镜像，并核对装上的 Bundle 是本版本' bash -c '
  for m in http https http-remote aihub; do [[ $1 == *"Bundle 版本 = 0.3.0-dev.26（$m）"* ]] || exit 1; done
  [[ $1 != *"smoke-local.sh polyforge-workstation-kiri:286-dev26-amd64"* && $1 != *"smoke-local.sh --https polyforge-workstation-kiri"* ]]' _ "$SL"
ok 'smoke-local：Bundle 版本取自 smoke-local.sh 的 Bundle status 行（running.version）' bash -c '
  grep -q "PASS: HOME 0700" "$1/steps/smoke-local.sh" && grep -q "running.version" "$1/steps/smoke-local.sh"' _ "$LIB"
ok 'msmoke.py：local-channel / local-channel-down 模式（宿主网络的 Caddy 绑在专用网段网关上；镜像 channel.json 指向它）' bash -c '
  python3 -m py_compile "$1/smoke/msmoke.py" && grep -q "'"'"'local-channel'"'"', '"'"'local-channel-down'"'"'" "$1/smoke/msmoke.py" &&
  grep -q "def local_channel" "$1/smoke/msmoke.py" && grep -q "'"'"'--network'"'"', '"'"'host'"'"'" "$1/smoke/msmoke.py"' _ "$LIB"
ok 'msmoke.py：local-channel 建网后先跑一个一次性容器，再绑网关地址（Kiri 有容器加入才建网桥）' bash -c '
  grep -qF "docker('"'"'run'"'"', '"'"'--rm'"'"', '"'"'--network'"'"', f'"'"'{a.prefix}-net'"'"', '"'"'--entrypoint'"'"', '"'"'true'"'"', CADDY)" "$1" &&
  (( $(grep -nF "'"'"'--entrypoint'"'"', '"'"'true'"'"', CADDY" "$1" | cut -d: -f1) < $(grep -nF "probe.bind((gateway, 0))" "$1" | cut -d: -f1) ))' _ "$LIB/smoke/msmoke.py"
CT=$T/ctree
mkdir -p "$CT/out/components"
echo '{}' > "$CT/out/manifest-1.0.0.json"
echo zip > "$CT/out/components/web.zip"
jq -cn '{components: [{name: "web", sha256: ("a" * 64)}]}' > "$CT/out/payload-1.0.0.json"
ok 'msmoke.py channel_tree：调用者 umask 077 时频道树从根目录起也是 0755/0644（tailscale-e2e 的 stage 以镜像的 node 读它）' bash -c '
  umask 077
  python3 -I -B -c "import sys; sys.path.insert(0, sys.argv[1]); import msmoke; msmoke.channel_tree(sys.argv[2], \"amd64\", sys.argv[3], \"1.0.0\")" \
    "$1" "$2/srv/good" "$2/out" || exit 1
  [[ $(stat -c %a "$2/srv/good") == 755 && -f $2/srv/good/channels/test/blobs/sha256/$(printf "a%.0s" {1..64}) &&
     -z $(find "$2/srv/good" \( -type d ! -perm 755 -o -type f ! -perm 644 \) -print -quit) ]]' _ "$LIB/smoke" "$CT"
ok 'smoke-local.sh：PID 1 是引擎的 init（docker-init 或 kiri-init），npm -g 装的命令按文件同一判断（HOME 是 station/home 的绑定，#321）' bash -c '
  grep -qF "grep -Eqx \"(docker|kiri)-init\" /proc/1/comm" "$1" && grep -qF "test \"\$(command -v pf-smoke-tool)\" -ef \"\$HOME/.local/bin/pf-smoke-tool\"" "$1" &&
  ! grep -qF "= docker-init" "$1"' _ "$APPS/workstation/smoke-local.sh"
ok 'common.sh：LOCAL_CHANNEL_SUBNET 是私有 /24' bash -c '[[ $1 =~ ^10\.[0-9]+\.[0-9]+\.0/24$ ]]' _ "$LOCAL_CHANNEL_SUBNET"
SE=$(DRY=1 MODE=image VERSION=0.3.0-dev.27 TAG=dev27 PFX=pf286-dev27- W=/w L=/l bash "$LIB/steps/ssh-e2e.sh" 2>&1)
ok 'ssh-e2e（dry-run）：本地频道镜像 → 测试安装包（同一 package-installer.sh，pin 本地频道镜像）→ real.ts（EXPECT_BUNDLE=本版本）→ 停本地频道' bash -c '
  up=${1%%msmoke.py local-channel --work*}; pkg=${1%%package-installer.sh*}; real=${1%%real.ts*}; down=${1%%msmoke.py local-channel-down*}
  [[ $1 == *"msmoke.py local-channel --work /w/testchan --prefix pf286-dev27-sshchan --subnet $2"* &&
     $1 == *"docker save -o /w/ssh-pkg/polyforge-base-0.3.0-dev.27-amd64.tar.save pf286-dev27-sshchan:test"* &&
     $1 == *"node /w/source/apps/workstation/service/adapters/oci-fixup.mjs /w/ssh-pkg/polyforge-base-0.3.0-dev.27-amd64.tar.save /w/ssh-pkg/polyforge-base-0.3.0-dev.27-amd64.tar >"* &&
     $1 == *"bash ./package-installer.sh v0.3.0-dev.27 /w/ssh-pkg/out --base /w/ssh-pkg/polyforge-base-0.3.0-dev.27-amd64.tar.zst"* &&
     $1 == *"PKG=/w/ssh-pkg/out/polyforge-host-installer-v0.3.0-dev.27.tar.gz"* && $1 == *"IMAGE=pf286-dev27-sshchan:test"* &&
     $1 == *"EXPECT_BUNDLE=0.3.0-dev.27"* && $1 != *"PKG=/w/installer/"* ]] || exit 1
  (( ${#up} < ${#pkg} && ${#pkg} < ${#real} && ${#real} < ${#down} ))' _ "$SE" "$LOCAL_CHANNEL_SUBNET"
ok 'ssh-e2e：real.ts 要求 EXPECT_BUNDLE 并核对装好主机的 bundle.mjs status 的 running.version' bash -c '
  grep -q "EXPECT_BUNDLE" "$1" && grep -q "running.version\|running?.version" "$1"' _ "$LIB/smoke/ssh/real.ts"
# rc.1: Kiri's docker save has no index.json; DinD's Docker 29 (containerd store) loaded it under a digest of its own.
ok 'ssh-e2e：real.ts 预载的 docker save 先经快照的 oci-fixup.mjs（SRC 旁边的 workstation/）' bash -c '
  grep -qF "docker save \"\$1\" | node \"\$2\" --quiet | docker exec -i" "$1" && grep -qF "/../workstation/service/adapters/oci-fixup.mjs" "$1"' _ "$LIB/smoke/ssh/real.ts"
ok 'caddy：新做的存档 docker save 先经快照的 oci-fixup.mjs 再 zstd（Kiri 的 save 不带 index.json）' bash -c '
  grep -qF "docker save \"\$CADDY_IMAGE_ID\" | node \"\$P/workstation/service/adapters/oci-fixup.mjs\" --quiet | zstd" "$1"' _ "$LIB/steps/caddy.sh"
# Node 24 strips the smokes' types itself: no --experimental-transform-types (the smokes and the client modules they
# import use no enum, namespace or parameter property). Without the env they parse, then stop at their first assert.
ok 'ssh-e2e（dry-run）：两个冒烟用 Node 自带的去类型运行，不带 --experimental-transform-types' bash -c '
  [[ $1 == *"node --disable-warning=ExperimentalWarning $2/smoke/ssh/real.ts"* && $1 == *"node --disable-warning=ExperimentalWarning $2/smoke/ssh/docker-install.ts"* &&
     $1 != *experimental-transform-types* ]]' _ "$SE" "$LIB"
for f in real docker-install; do
  ok "ssh-e2e：$f.ts 在 Node 自带的去类型下能解析（缺环境变量时停在第一个断言）" bash -c '
    out=$(env -i PATH="$PATH" node --disable-warning=ExperimentalWarning "$1" 2>&1); [[ $out == *"SRC is required"* ]]' _ "$LIB/smoke/ssh/$f.ts"
done

# ---------------------------------------------------------------- ssh-e2e's precheck line, the client's own sentence
# real.ts asserts the precheck's `user` line for its root login: it must be the one the client builds
# (V/client/src/shared/workstation-copy.ts), else the next full release's ssh-e2e fails.
SSH_USER_LINE=$(sed -n "s/.*check\.id === 'user')?\.message, '\(.*\)');$/\1/p" "$LIB/smoke/ssh/real.ts")
eq 'ssh-e2e 断言的预检「容器用户」一行与客户端为 root 登录生成的一致' "$SSH_USER_LINE" \
  node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e \
  'const { WORKSTATION_COPY } = await import(process.argv[1]); process.stdout.write(WORKSTATION_COPY.check.user.login("0"))' \
  "$APPS/client/src/shared/workstation-copy.ts"

# HTTPS-HOST (dev.31): a host published on a non-loopback address is HTTPS only (install-workstation.sh refuses --scheme
# http unless it binds loopback; the client's installPlanIssue follows it), so every install plan the ssh-e2e smokes
# give names https or a loopback host; real.ts's hosts are all HTTPS, the Caddy image the package pins in the server
# before the first install.
ssh_plans_https() {   # ssh_plans_https FILE...: each file has an install plan literal, every one https or loopback
  local f line n
  for f; do
    n=0
    while IFS= read -r line; do
      [[ $line =~ scheme:\ \'(https?)\',\ host:\ ([^,]+), ]] || continue
      n=$((n + 1))
      [[ ${BASH_REMATCH[1]} == https || ${BASH_REMATCH[2]} =~ ^\'(127\.|::1|localhost) ]] || { echo "$f: http 计划、非回环地址：$line"; return 1; }
    done < "$f"
    (( n > 0 )) || { echo "$f 里没有安装计划"; return 1; }
  done
}
ok 'ssh-e2e：real.ts 与 docker-install.ts 的安装计划都是 https（非回环地址只能用 HTTPS，HTTPS-HOST）' \
  ssh_plans_https "$LIB/smoke/ssh/real.ts" "$LIB/smoke/ssh/docker-install.ts"
ok 'ssh-e2e：real.ts 在第一次安装之前把 Caddy 镜像载入服务器（HTTPS 主机的前端）' bash -c '
  load=$(grep -n "docker exec -i \${name} docker load\`, .load., caddyTar" "$1" | head -n 1 | cut -d: -f1)
  first=$(grep -n "await core.install(" "$1" | head -n 1 | cut -d: -f1)
  [[ -n $load && -n $first ]] && (( load < first ))' _ "$LIB/smoke/ssh/real.ts"

# ---------------------------------------------------------------- verify and mac (dry-run)
VF=$(VERIFY_PARALLEL=0 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
# two lanes (owner 12-05): test-browser beside the other 13, one hold of the heavy lock; serial above the load limit
VFP=$(VERIFY_PARALLEL_MAX_LOAD=100000 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run，两路）：test-browser 一路（Playwright workers 4）、其余 13 项另一路，一次拿重任务锁，各项不再各自 flock' bash -c '
  [[ $1 == *"两路并行"*"一次拿重任务锁 $2"*"test-browser（Playwright workers 4）| typecheck test-unit test-e2e-workstation"* &&
     $1 == *"CLIENT_BROWSER_WORKERS=4 npm run test:browser"* && $1 == *"(cd /w/source/apps/client && npm run typecheck)"* &&
     $1 != *"flock $2 unshare"* ]]' _ "$VFP" "$HEAVY_LOCK"
VFPO=$(VERIFY_PARALLEL_MAX_LOAD=100000 VERIFY_BROWSER_WORKERS=3 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run，两路）：VERIFY_BROWSER_WORKERS 可覆盖默认值' bash -c '
  [[ $1 == *"test-browser（Playwright workers 3）"* && $1 == *"CLIENT_BROWSER_WORKERS=3 npm run test:browser"* ]]' _ "$VFPO"
VFS=$(VERIFY_PARALLEL_MAX_LOAD=0 DRY=1 MODE=full VERSION=0.3.0-dev.25 TAG=dev25 PFX=pf286-dev25- W=/w L=/l bash "$LIB/steps/verify.sh" 2>&1)
ok 'verify（dry-run）：负载超过上限 → 串行，每项各自 flock，不加 Playwright workers' bash -c '
  [[ $1 == *"串行跑"* && $1 == *"flock $2 unshare -n sh -c "*"npm run test:browser"* && $1 != *CLIENT_BROWSER_WORKERS* ]]' _ "$VFS" "$HEAVY_LOCK"
ok 'verify（dry-run）：说明按项复用，列出本提交每项是复用还是要跑' bash -c '[[ $1 == *"按项复用门禁记录"* && $1 == *"# typecheck"*"要跑"* ]]' _ "$VF"
ok 'verify（dry-run）：M 的 boot、launcher、channel、site 测试都跑' bash -c '
  for t in boot-test launcher-test channel-test site-test kiri-bundle-test; do [[ $1 == *"> /l/verify/$t.log"* ]] || exit 1; done' _ "$VF"
ok 'verify（dry-run）：本机 Kiri 冒烟 test:local 在自己的源码副本里跑' bash -c '
  [[ $1 == *"run-desktop-smoke.sh source /w/source/apps/client /w/local test:local) > /l/verify/test-local.log"* ]]' _ "$VF"
ok 'verify（dry-run）：test:local 在只有 lo 的网络命名空间里跑（固定端口 30143），也在自己的 pid 命名空间里（ps 只见冒烟自己的 Kiri 替身）' bash -c '
  [[ $1 == *"flock $2 unshare -n -p -f --mount-proc sh -c "*" netns bash "*"run-desktop-smoke.sh source /w/source/apps/client /w/local test:local)"* ]]' _ "$VF" "$HEAVY_LOCK"
MC=$(DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l DIST_CHANNEL=dev bash "$LIB/steps/mac.sh" 2>&1)
ok 'mac（dry-run）：应用不带镜像（MACSPLIT：没有 export-base、PF_KIRI_BASE_DIR），PF_APP_RELEASE 是本版本，配对的 arm64 base 是本次的导出，没有 seed 与 feed 残留' bash -c '
  [[ $1 != *export-base.mjs* && $1 != *PF_KIRI_BASE_DIR* && $1 != *kiri-base* && $1 == *"PF_APP_RELEASE=0.3.0-dev.26"* &&
     $1 == *"W/mac-base.json ← W/host/polyforge-base-0.3.0-dev.26-arm64.json"* &&
     $1 == *"verify-mac.py /w polyforge-client_0.3.0_mac_arm64-kiri-bundled-adhoc.zip 0.3.0-dev.26"* &&
     $1 != *PF_KIRI_UPDATE_CONFIG* && $1 != *PF_CLIENT_UPDATE_FEED_URL* && $1 != *export-seed* && $1 != *PF_KIRI_SEED_DIR* &&
     $1 != *rollback-to-previous* && $1 == *"Polyforge-0.3.0-dev.26-arm64.zip"* && $1 != *"/image/0.3.0-dev.26/arm64"* ]]' _ "$MC"
ok 'verify-mac.py：ZIP 每一项其他用户可读（目录可进），链接除外' bash -c '
  grep -qF "zipfile.ZipFile(zip_path)" "$1" && grep -qF "0o005 if item.is_dir() else 0o004" "$1" && grep -qF "stat.S_ISLNK(mode)" "$1"' _ "$LIB/smoke/verify-mac.py"
MA=$(DRY=1 MODE=app VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W=/w L=/l DIST_CHANNEL=dev FULL_VERSION=0.3.0-dev.27 FULL_IMAGE_arm64=img:27 bash "$LIB/steps/mac.sh" 2>&1)
ok 'mac（dry-run，app）：不 export、不用镜像存档，配对的 arm64 base 是频道上线的 base/arm64（验签）' bash -c '
  [[ $1 != *export-base.mjs* && $1 != *link_into* && $1 != *"/image/0.3.0-dev.27/arm64"* && $1 != *PF_KIRI_BASE_DIR* &&
     $1 == *"W/mac-base.json ← 频道 dev 上线的 base/arm64"* && $1 == *"PF_APP_RELEASE=0.3.0-dev.29"* &&
     $1 == *"verify-mac.py /w polyforge-client_0.3.0_mac_arm64-kiri-bundled-adhoc.zip 0.3.0-dev.29"* ]]' _ "$MA"
# live_mac_base (an app run's base, MACSPLIT): the mirror's live base/arm64 pointer, verified
LB=$T/lb-root/dl/channels/dev/base/arm64
mkdir -p "$LB"
jq -cn '{schema: 2, kind: "base", channel: "dev", version: "0.3.0-dev.30", published: "2026-12-05T00:00:00Z", platform: "linux/arm64",
  level: 1, stage0: 2, imageId: "sha256:\("a" * 64)", file: "polyforge-base-0.3.0-dev.30-arm64.tar.zst", size: 1, sha256: ("b" * 64)}' > "$T/lb-payload.json"
node "$APPS/workstation/channel/envelope.mjs" sign --name dev "$T/lb-payload.json" "$LB/manifest.json" < "$T/test-private.pem" > /dev/null
eq 'live_mac_base：验签后给出 version、level、imageId、stage0' "{\"version\":\"0.3.0-dev.30\",\"level\":1,\"imageId\":\"sha256:$(printf 'a%.0s' {1..64})\",\"stage0\":2}" \
  bash -c '. "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" dev); live_mac_base "$2" dev' _ "$LIB/common.sh" "$T/lb-root" "$T/test-public.pem"
no 'live_mac_base：换了公钥 → 拒绝' bash -c '. "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" other); live_mac_base "$2" dev' _ "$LIB/common.sh" "$T/lb-root" "$T/test-public.pem"
no 'live_mac_base：频道还没有 arm64 base → 拒绝' bash -c '. "$1"; P=$APPS PUBKEY=$3 DEV_KEY_ID=$(key_id "$3" dev); live_mac_base "$2" stable' _ "$LIB/common.sh" "$T/lb-root" "$T/test-public.pem"
PK=$(DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l DIST_CHANNEL=dev DIST_KEY_NAME=dev PUBLISHED=2026-12-02T00:00:00Z \
  bash "$LIB/steps/package.sh" 2>&1)
ok 'package（dry-run）：新 CLI（--published、--requires-base 1、--key-name dev、--expect-key-id），私钥只走 stdin，没有老格式与 W/release' bash -c '
  [[ $1 == *"package.mjs --version 0.3.0-dev.26 --channel dev --arch amd64"*"--out /w/bundle --published 2026-12-02T00:00:00Z --requires-base 1 --stage0 2 --security false --key-name dev --expect-key-id dev-1a312310322d2bf5"*"< $2 >> /l/package.log"* &&
     $1 != *PRIVATE* && $1 != *legacy* && $1 != *"/w/release"* ]]' _ "$PK" "$KEY"
IM=$(DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l DIST_CHANNEL=dev DIST_KEY_NAME=dev bash "$LIB/steps/images.sh" 2>&1)
ok 'images（dry-run）：FROM B（L4）的 OCI 布局（按 digest），无种子（无 bundle 上下文、PF_IMAGE_VERSION），自己的 builder，test-in-image --host 不带 --key-id、TMPDIR 在 W，amd64 导出 zstd' bash -c '
  [[ $1 == *"--build-context base=oci-layout://"*"/base/L4/amd64/oci@"* && $1 == *"buildx build --builder pf286-dev26-builder"* &&
     $1 != *"build-context bundle="* && $1 != *PF_ARTIFACT_* && $1 == *"--build-arg PF_IMAGE_VERSION=0.3.0-dev.26 --build-arg PF_BASE_LEVEL=4"* &&
     $1 == *"env TMPDIR=/w/tmp bash /w/source/apps/workstation/kiri/base/test-in-image.sh polyforge-workstation-kiri:286-dev26-amd64 --host --bundle /w/bundle/amd64/components >"* && $1 != *"--key-id"* &&
     $1 != *PF_CHANNEL_KEY_ID* && $1 == *"polyforge-base-0.3.0-dev.26-amd64.tar.zst"* && $1 == *"docker buildx rm pf286-dev26-builder"* ]]' _ "$IM"
ok 'images（dry-run）：存档由 BuildKit 在同一次构建里导出（载入 + type=docker,dest=W/image-<arch>/image.tar，层不压缩），不用 docker save（Kiri 的不带 index.json）' bash -c '
  [[ $1 == *"--platform linux/amd64 --provenance=false --progress plain --output type=docker --output type=docker"*"dest=/w/image-amd64/image.tar"*"compression=uncompressed"*"force-compression=true"* &&
     $1 == *"--platform linux/arm64 --provenance=false --progress plain --output type=docker --output type=docker"*"dest=/w/image-arm64/image.tar"*"compression=uncompressed"*"force-compression=true"* &&
     $1 != *"--load"* && $1 != *"docker save"* && $1 == *"rm -f /w/image-amd64/image.tar /w/image-arm64/image.tar"* ]]' _ "$IM"
ok 'images（dry-run）：两架构的门禁带上本架构的 Bundle（原生冒烟），任何门禁或测试失败都停，不再记 QEMU 下的测试失败' bash -c '
  for a in amd64 arm64; do
    [[ $1 == *"test-in-image.sh polyforge-workstation-kiri:286-dev26-$a --host --bundle /w/bundle/$a/components > /l/image-gates-$a.log"* ]] || exit 1
  done
  ! grep -q "emulated-test-failures\|dpkg --print-architecture" "$2"' _ "$IM" "$LIB/steps/images.sh"
ok 'images：两个导出都用多线程 zstd（-19 -T0），amd64 在本步骤、arm64 在 export-base.mjs' bash -c '
  grep -q "zstd -q -19 -T0 -o " "$1" && grep -q "const zstdLevel = .-19.;" "$2" && grep -q "zstdLevel, .-T0.," "$2"' _ "$LIB/steps/images.sh" "$APPS/workstation/kiri/export-base.mjs"
ok 'images（dry-run，MACSPLIT）：arm64 也导出为频道文件（export-base：BuildKit 的存档核对镜像 ID + zstd，Node 解压核对）→ W/host 的 arm64 tar.zst 与描述' bash -c '
  [[ $1 == *"export-base.mjs "*" 0.3.0-dev.26 /w/image-arm64/image.tar /w/host-arm64) > /l/images-export-arm64.log"* && $1 == *"polyforge-base-0.3.0-dev.26-arm64.tar.zst"* &&
     $1 == *"polyforge-base-0.3.0-dev.26-arm64.json"* && $1 == *manifestDigest* ]]' _ "$IM"
# polyforge#302: the shared AIHub's channel files per arch, from pf's aihub and the snapshot's deploy/Dockerfile, built by
# BuildKit like the host images (loaded + its archive in one build, never docker save); the deploy package from the snapshot.
AH=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/aihub.sh" 2>&1)
ok 'aihub（dry-run）：每架构 pf 的 aihub + 快照的 deploy/Dockerfile，自己的 builder，载入与存档同一次构建（层不压缩），不用 docker save' bash -c '
  for a in amd64 arm64; do
    [[ $1 == *"/w/pf-artifact/$a/aihub"*"/w/aihub/ctx-$a/aihub"* && $1 == *"/w/source/deploy/Dockerfile"*"/w/aihub/ctx-$a/Dockerfile"* ]] || exit 1
    [[ $1 == *"buildx build --builder pf286-dev26-builder --platform linux/$a --provenance=false --progress plain --output type=docker --output type=docker"*"dest=/w/aihub/image-$a.tar"*"compression=uncompressed"*"force-compression=true -t pf286-dev26-aihub:$a ."* ]] || exit 1
    [[ $1 == *"polyforge-aihub-0.3.0-dev.26-$a.tar.zst"* ]] || exit 1
  done
  [[ $1 != *"docker save"* && $1 != *"--load"* && $1 == *"docker buildx rm pf286-dev26-builder"* && $1 == *"rm -f /w/aihub/image-amd64.tar /w/aihub/image-arm64.tar"* ]]' _ "$AH"
ok 'aihub（dry-run）：aihub 以 0755、Dockerfile 以 0644 进构建上下文（COPY 保留上下文的模式，umask 077 下 aihub 是 0700）' bash -c '
  for a in amd64 arm64; do
    [[ $1 == *"install -m 0755 /w/pf-artifact/$a/aihub /w/aihub/ctx-$a/aihub"* && $1 == *"install -m 0644 /w/source/deploy/Dockerfile /w/aihub/ctx-$a/Dockerfile"* ]] || exit 1
  done' _ "$AH"
ok 'aihub（dry-run）：核对 index.json 一个镜像、config = 镜像 ID、镜像里 /aihub 的 sha256 = pf 的 SHA256SUMS、--version = v0.3.0-dev.26、HTTP 有应答、入口 /aihub、平台；部署包取自快照' bash -c '
  [[ $1 == *"index.json"* && $1 == *SHA256SUMS* && $1 == *"v0.3.0-dev.26"* && $1 == *"HTTP"* && $1 == *"入口是 /aihub"* && $1 == *"平台 linux/arm64"* &&
     $1 == *"polyforge-aihub-deploy-0.3.0-dev.26.tar.gz"* && $1 == *"/w/source/.polyforge/deploy.sh"* ]]' _ "$AH"
AK=$T/aihub-kit
mkdir -p "$AK/src/.polyforge" "$AK/src/deploy/sql/v0.3.0" "$AK/src/deploy/sql/v0.3.1"
printf '#!/bin/sh\n# usage: deploy.sh v<version> --on-server --package <dir> (--dry-run | --confirm v<version>)\necho deploy\n' > "$AK/src/.polyforge/deploy.sh"
printf 'package sql\n' > "$AK/src/deploy/sql/embed.go"
printf 'select 1;\n' > "$AK/src/deploy/sql/v0.3.0/001.sql"
printf 'select 2;\n' > "$AK/src/deploy/sql/v0.3.1/001.sql"
printf 'services: {}\n' > "$AK/src/deploy/docker-compose.yml"
printf 'v0.3.0-dev.31\nv0.3.0-rc.1\n' > "$AK/versions"
ok 'aihub_kit：部署包 = deploy.sh（可执行）+ sql/<版本>/ + docker-compose.yml，不带 embed.go' bash -c '
  . "$1"; aihub_kit "$2/src" "$2/a.tar.gz" 1765000000 "$2/versions" || exit 1
  [[ $(tar -tzf "$2/a.tar.gz" | LC_ALL=C sort | tr "\n" " ") == "./ ./deploy.sh ./docker-compose.yml ./released-versions ./sql/ ./sql/SHA256SUMS ./sql/v0.3.0/ ./sql/v0.3.0/001.sql ./sql/v0.3.1/ ./sql/v0.3.1/001.sql " ]] || exit 1
  [[ $(tar -tvzf "$2/a.tar.gz" ./deploy.sh) == -rwxr-xr-x\ 0/0* ]]' _ "$LIB/common.sh" "$AK"
ok 'aihub_kit：同一快照两次打包字节相同（排序、属主 0、mtime 固定、gzip 不带时间）' bash -c '
  . "$1"; sleep 1; aihub_kit "$2/src" "$2/b.tar.gz" 1765000000 "$2/versions" && cmp -s "$2/a.tar.gz" "$2/b.tar.gz"' _ "$LIB/common.sh" "$AK"
# Two runs on one file system read directories in the same order, so the byte comparison above cannot see a lost
# --sort=name: the archive's own order (not re-sorted here) must be the sorted one. The 0/0 above holds because the
# names are numeric (--numeric-owner); run as root without it, tar would list root/root.
eq 'aihub_kit：包里条目按名排序（原始顺序，不靠目录读出的顺序）' './ ./deploy.sh ./docker-compose.yml ./released-versions ./sql/ ./sql/SHA256SUMS ./sql/v0.3.0/ ./sql/v0.3.0/001.sql ./sql/v0.3.1/ ./sql/v0.3.1/001.sql ./sql/v0.3.1/002.sql ./sql/v0.3.1/010.sql ./sql/v0.3.1/a.sql ./sql/v0.3.1/b.sql ./sql/v0.3.1/z.sql' \
  bash -c '. "$1"; for f in z b 010 a 002; do printf "select 3;\n" > "$2/src/deploy/sql/v0.3.1/$f.sql"; done
    aihub_kit "$2/src" "$2/o.tar.gz" 1765000000 "$2/versions" && tar -tzf "$2/o.tar.gz" | tr "\n" " " | sed "s/ $//"
    rm -f "$2"/src/deploy/sql/v0.3.1/{z,b,010,a,002}.sql' _ "$LIB/common.sh" "$AK"
# polyforge#302 deploy review 1: the package seals its sql/ (sql/SHA256SUMS, deploy.sh --on-server checks it) and
# lists the versions a server may run (released-versions: a running pre-release must be one).
ok 'aihub_kit：sql/SHA256SUMS 逐个文件封住 sql/（服务器模式核对），released-versions 是给的版本清单' bash -c '
  rm -rf "$2/x" && mkdir -p "$2/x" && tar -xzf "$2/a.tar.gz" -C "$2/x" || exit 1
  [[ $(cut -d " " -f3 "$2/x/sql/SHA256SUMS" | tr "\n" " ") == "v0.3.0/001.sql v0.3.1/001.sql " ]] || exit 1
  (cd "$2/x/sql" && sha256sum -c --strict --quiet SHA256SUMS) && cmp -s "$2/x/released-versions" "$2/versions"' _ "$LIB/common.sh" "$AK"
no 'aihub_kit：没有版本清单文件 → 失败' bash -c '. "$1"; aihub_kit "$2/src" "$2/e.tar.gz" 1765000000 "$2/no-such-file"' _ "$LIB/common.sh" "$AK"
# The frozen rule at release time (deploy review 1): a deploy/sql/<v> a shipped revision (a v* tag, or the commit of a
# release the kit recorded) carries must be byte for byte the one this commit ships; the retired v2.x line excepted.
FZ=$T/frozen-repo
git init -q -b main "$FZ"
fz() { git -C "$FZ" -c user.email=t@t -c user.name=t "$@"; }
mkdir -p "$FZ/deploy/sql/v1.0.0" "$FZ/deploy/sql/v2.20.6"
printf 'select 1;\n' > "$FZ/deploy/sql/v1.0.0/upgrade.sql"; printf 'select 2;\n' > "$FZ/deploy/sql/v2.20.6/upgrade.sql"
fz add -A && fz commit -q -m one && fz tag v1.0.0
mkdir -p "$FZ/deploy/sql/v1.1.0"; printf 'select 3;\n' > "$FZ/deploy/sql/v1.1.0/upgrade.sql"
fz add -A && fz commit -q -m two
FZ_REL=$(git -C "$FZ" rev-parse HEAD)   # a channel release of this commit (no tag): it shipped v1.1.0
ok 'sql_frozen：已发出的目录都没动、新目录（只在本次提交里）→ 通过' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
printf 'select 2; -- edited\n' > "$FZ/deploy/sql/v2.20.6/upgrade.sql"; fz commit -q -am retired
ok 'sql_frozen：退役的 v2.x 目录改了不算（deploy.sh 也按名排除它们）' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
printf 'select 3; -- edited\n' > "$FZ/deploy/sql/v1.1.0/upgrade.sql"; fz commit -q -am edited-channel
no 'sql_frozen：改了某次频道发布（记录的提交，没有 tag）发出的目录 → 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
ok 'sql_frozen：停下时说出目录和发出它的版本' bash -c '. "$1"; out=$(sql_frozen "$2" HEAD v1.0.0 "$3") && exit 1; [[ $out == *"deploy/sql/v1.1.0"*"${3:0:12}"* ]]' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
fz checkout -q "$FZ_REL" -- deploy/sql/v1.1.0 && fz commit -q -m restore
printf 'select 1; -- edited\n' > "$FZ/deploy/sql/v1.0.0/upgrade.sql"; fz commit -q -am edited-tag
no 'sql_frozen：改了已发版 tag 里的目录 → 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD v1.0.0 "$3"' _ "$LIB/common.sh" "$FZ" "$FZ_REL"
no 'sql_frozen：记录的发布提交读不到（不能比对）→ 拒绝' bash -c '. "$1"; sql_frozen "$2" HEAD "$(printf 0%.0s {1..40})"' _ "$LIB/common.sh" "$FZ"
eq 'shipped_revs：仓库的 v* tag 加 releases.tsv 记的提交（第 6 列）' "v1.0.0 $FZ_REL" bash -c '
  . "$1"; REPO=$2; STATE_DIR=$3; mkdir -p "$3"
  printf "0.3.0-rc.2\tbundle\tt\tw\tf\t%s\n0.3.0-dev.28\tbundle\tt\tw\tf\n" "$4" > "$3/releases.tsv"
  shipped_revs | tr "\n" " " | sed "s/ $//"' _ "$LIB/common.sh" "$FZ" "$T/fz-state" "$FZ_REL"
eq 'released_versions：v* tag 加 releases.tsv 记的版本（加 v），排序去重' 'v0.3.0-dev.28 v0.3.0-rc.2 v1.0.0' bash -c '
  . "$1"; REPO=$2; STATE_DIR=$3; released_versions | tr "\n" " " | sed "s/ $//"' _ "$LIB/common.sh" "$FZ" "$T/fz-state"
# A fragmented file (.polyforge/fragments.conf) ships whole: the freeze refuses a commit whose fragments still wait.
ok 'fragments_assembled：没有 fragments.conf → 通过' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
mkdir -p "$FZ/.polyforge" "$FZ/docs/notes.d"; printf 'doc=docs/notes.md docs/notes.d\nsection=^## v\n' > "$FZ/.polyforge/fragments.conf"
printf 'h\n' > "$FZ/docs/notes.md"; fz add -A && fz commit -q -m frag-conf
ok 'fragments_assembled：声明了但没有片段 → 通过' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
printf '## v1.1.0, x (p#1)\n' > "$FZ/docs/notes.d/1.md"; fz add -A && fz commit -q -m frag-waits
no 'fragments_assembled：有等待拼接的片段 → 拒绝' bash -c '. "$1"; fragments_assembled "$2" HEAD' _ "$LIB/common.sh" "$FZ"
ok 'fragments_assembled：停下时说出片段和 assemble 命令' bash -c '. "$1"; out=$(fragments_assembled "$2" HEAD) && exit 1; [[ $out == *"docs/notes.d/1.md"*"tools/fragments assemble"* ]]' _ "$LIB/common.sh" "$FZ"
fz rm -q -r docs/notes.d .polyforge && fz commit -q -m frag-assembled
ok 'preflight 与 freeze 都核对片段已拼接' bash -c 'grep -q "verdict .没有等待拼接的片段.* fragments_assembled \"\$REPO\" HEAD" "$1" && [[ $(grep -c "fragments_assembled \"\$REPO\" \"\$commit\"" "$2") == 2 ]]' _ "$LIB/steps/preflight.sh" "$LIB/steps/freeze.sh"
ok 'preflight：有 aihub 步的计划核对目录冻结（sql_frozen 对 HEAD 与已发版本）' bash -c '
  grep -q "^! in_plan \"\$MODE\" aihub || verdict .*sql_frozen \"\$REPO\" HEAD \$(shipped_revs)" "$1"' _ "$LIB/steps/preflight.sh"
ok 'aihub 步：打包前再核目录冻结，部署包带上 released-versions' bash -c '
  grep -q "sql_frozen \"\$REPO\" \"\$(cat \"\$W/source-commit.txt\")\" \$(shipped_revs)" "$1" && grep -q "released_versions > " "$1"' _ "$LIB/steps/aihub.sh"
no 'aihub_kit：快照的 deploy.sh 没有服务器模式（--on-server）→ 失败' bash -c '
  . "$1"; mkdir -p "$2/old/.polyforge" "$2/old/deploy/sql" && printf "#!/bin/sh\necho deploy\n" > "$2/old/.polyforge/deploy.sh" &&
  printf "services: {}\n" > "$2/old/deploy/docker-compose.yml" && aihub_kit "$2/old" "$2/d.tar.gz" 1765000000 "$2/versions"' _ "$LIB/common.sh" "$AK"
ok 'aihub_deploy_ready：停下时说缺服务器模式、Mac 应用的「升级…」装不上' bash -c '
  out=$(. "$1"; aihub_deploy_ready "$2/old/.polyforge/deploy.sh" 2>&1) && exit 1; [[ $out == *"--on-server"*"「升级…」"* ]]' _ "$LIB/common.sh" "$AK"
ok 'aihub_deploy_ready：有 --on-server 的 deploy.sh 通过' bash -c '. "$1"; aihub_deploy_ready "$2/src/.polyforge/deploy.sh"' _ "$LIB/common.sh" "$AK"
no 'aihub_kit：快照里没有 .polyforge/deploy.sh → 失败' bash -c '. "$1"; mkdir -p "$2/empty/deploy/sql"; aihub_kit "$2/empty" "$2/c.tar.gz" 1765000000 "$2/versions"' _ "$LIB/common.sh" "$AK"
mkdir -p "$AK/w/aihub"
for a in amd64 arm64; do
  printf '{"platform":"linux/%s","imageId":"sha256:%s","manifestDigest":"sha256:%s","aihub":{"sha256":"%s"}}\n' "$a" "$(printf 'a%.0s' {1..64})" \
    "$(printf 'b%.0s' {1..64})" "$(printf 'c%.0s' {1..64})" > "$AK/w/aihub/polyforge-aihub-0.3.0-dev.26-$a.json"
done
eq 'aihub_items：两个 aihub 条目（存档、部署包、imageId、manifestDigest、aihub.sha256），stage.mjs 的形状' \
  "$(for a in arm64 amd64; do printf '{"kind":"aihub","arch":"%s","file":"%s/w/aihub/polyforge-aihub-0.3.0-dev.26-%s.tar.zst","deploy":"%s/w/aihub/polyforge-aihub-deploy-0.3.0-dev.26.tar.gz","payload":{"imageId":"sha256:%s","manifestDigest":"sha256:%s","aihub":{"sha256":"%s"}}}\n' \
    "$a" "$AK" "$a" "$AK" "$(printf 'a%.0s' {1..64})" "$(printf 'b%.0s' {1..64})" "$(printf 'c%.0s' {1..64})"; done)" \
  bash -c '. "$1"; aihub_items "$2/w" 0.3.0-dev.26' _ "$LIB/common.sh" "$AK"
no 'aihub_items：描述的平台不是该架构 → 失败' bash -c '. "$1"; sed -i "s#linux/arm64#linux/amd64#" "$2/w/aihub/polyforge-aihub-0.3.0-dev.26-arm64.json"; aihub_items "$2/w" 0.3.0-dev.26' _ "$LIB/common.sh" "$AK"
# polyforge#302 review 2 and 3: aihub.sh's checks of a built image, without Docker. aihub_image_ok ARCH VERSION TAR
# INSPECT WANT_SHA GOT_SHA GOT_VERSION HTTP_CODE prints the archive's manifest digest; each case below breaks one check.
AI=$T/aihub-image
AID=$(printf 'd%.0s' {1..64}) AMD=$(printf 'e%.0s' {1..64}) ASHA=$(printf 'f%.0s' {1..64})
mkdir -p "$AI"
mk_aihub_tar() {   # mk_aihub_tar OUT CONFIG DIGEST...: index.json names DIGEST... (none: no index.json), manifest.json's Config
  local d=$AI/x
  rm -rf "$d" && mkdir -p "$d"
  jq -n --arg c "$2" '[{Config: $c, RepoTags: ["pf286-dev26-aihub:amd64"], Layers: []}]' > "$d/manifest.json"
  if (( $# > 2 )); then
    jq -n '{schemaVersion: 2, manifests: [$ARGS.positional[] | {mediaType: "application/vnd.oci.image.manifest.v1+json", digest: .}]}' --args "${@:3}" > "$d/index.json"
    tar -cf "$1" -C "$d" index.json manifest.json
  else
    tar -cf "$1" -C "$d" manifest.json
  fi
}
mk_aihub_inspect() {   # mk_aihub_inspect OUT ENTRYPOINT CMD [ARCH [ID]]: docker image inspect's array
  jq -n --arg id "${5-sha256:$AID}" --argjson e "$2" --argjson c "$3" --arg a "${4:-amd64}" \
    '[{Id: $id, Os: "linux", Architecture: $a, Config: {Entrypoint: $e, Cmd: $c}}]' > "$1"
}
AEP='["/aihub","-data-dir","/data","-listen",":8080"]'
mk_aihub_tar "$AI/ok.tar" "blobs/sha256/$AID" "sha256:$AMD"
mk_aihub_tar "$AI/two.tar" "blobs/sha256/$AID" "sha256:$AMD" "sha256:$AID"
mk_aihub_tar "$AI/none.tar" "blobs/sha256/$AID"
mk_aihub_tar "$AI/other-config.tar" "blobs/sha256/$AMD" "sha256:$AMD"
mk_aihub_tar "$AI/empty-config.tar" "blobs/sha256/" "sha256:$AMD"   # what the config check alone would accept for an empty ID
mk_aihub_inspect "$AI/ok.json" "$AEP" null
mk_aihub_inspect "$AI/sh.json" '["/bin/sh","-c","/aihub -data-dir /data"]' null
mk_aihub_inspect "$AI/cmd.json" "$AEP" '["-dev"]'
mk_aihub_inspect "$AI/no-ep.json" null '["/aihub"]'
mk_aihub_inspect "$AI/bare.json" null null
mk_aihub_inspect "$AI/arm.json" "$AEP" null arm64
mk_aihub_inspect "$AI/no-id.json" "$AEP" null amd64 ''
aiok() {   # aiok [NAME=VALUE...]: aihub_image_ok on the good inputs, NAME (tar inspect want got version code) replaced
  local arch=amd64 tar=$AI/ok.tar inspect=$AI/ok.json want=$ASHA got=$ASHA version=v0.3.0-dev.26 code=404 kv
  for kv in "$@"; do local "$kv"; done
  bash -c '. "$1"; shift; aihub_image_ok "$@"' _ "$LIB/common.sh" "$arch" 0.3.0-dev.26 "$tar" "$inspect" "$want" "$got" "$version" "$code"
}
eq 'aihub_image_ok：都对 → 打印存档的 manifest digest' "sha256:$AMD" aiok
ai_says() {   # ai_says NAME=VALUE WANT...: aihub_image_ok with one input replaced fails and its message has WANT... in order
  local out w pat=*
  out=$(aiok "$1" 2>&1) && return 1
  for w in "${@:2}"; do pat+="$w*"; done
  # shellcheck disable=SC2053
  [[ $out == $pat ]]
}
ok 'aihub_image_ok：任何 HTTP 应答都算起来了（200、500）' bash -c '[[ $1 == sha256:* && $2 == sha256:* ]]' _ "$(aiok code=200)" "$(aiok code=500)"
no 'aihub_image_ok：存档 index.json 有两个镜像 → 失败' aiok tar="$AI/two.tar"
no 'aihub_image_ok：存档没有 index.json（docker save 的老样子）→ 失败' aiok tar="$AI/none.tar"
no 'aihub_image_ok：存档 manifest.json 的 Config 不是镜像 ID → 失败' aiok tar="$AI/other-config.tar"
no 'aihub_image_ok：镜像里 /aihub 的 sha256 与 pf 的不同 → 失败' aiok got="$AMD"
no 'aihub_image_ok：SHA256SUMS 没有这一架构（期望值为空）、镜像里也读不出 → 失败' aiok want= got=
no 'aihub_image_ok：/aihub --version 是别的版本 → 失败' aiok version=v0.3.0-dev.25
no 'aihub_image_ok：/aihub --version 带多余字样 → 失败' aiok version='v0.3.0-dev.26 (dirty)'
no 'aihub_image_ok：/aihub --version 失败（空）→ 失败' aiok version=
no 'aihub_image_ok：120 秒内没有 HTTP 应答（000）→ 失败' aiok code=000
no 'aihub_image_ok：探针没有拿到状态码（空）→ 失败' aiok code=
no 'aihub_image_ok：镜像入口不是 /aihub（sh -c 起它）→ 失败' aiok inspect="$AI/sh.json"
no 'aihub_image_ok：入口是 /aihub 但另有 Cmd → 失败' aiok inspect="$AI/cmd.json"
no 'aihub_image_ok：没有入口、Cmd 起 /aihub → 失败' aiok inspect="$AI/no-ep.json"
no 'aihub_image_ok：既没有入口也没有 Cmd（底座的默认程序）→ 失败' aiok inspect="$AI/bare.json"
no 'aihub_image_ok：镜像平台不是该架构（arm64 当 amd64）→ 失败' aiok inspect="$AI/arm.json"
no 'aihub_image_ok：inspect 没有镜像 ID → 失败' aiok inspect="$AI/no-id.json"
no 'aihub_image_ok：inspect 没有镜像 ID，存档的 Config 恰是 blobs/sha256/（只有 ID 那一项能拒）→ 失败' aiok inspect="$AI/no-id.json" tar="$AI/empty-config.tar"
ok 'aihub_image_ok：停下时说出哪一项（版本：实际与应为）' ai_says version=v0.3.0-dev.25 --version v0.3.0-dev.25 v0.3.0-dev.26
ok 'aihub_image_ok：停下时说出哪一项（入口：实际的入口）' ai_says inspect="$AI/sh.json" 入口 /bin/sh /aihub
ok 'aihub.sh：五项核对与入口、平台都交给 aihub_image_ok（inspect 存进 W/aihub），失败即停' bash -c '
  grep -q "docker image inspect \"\$tag\" > \"\$out/inspect-\$arch.json\"" "$1" &&
  grep -q "digest=\$(aihub_image_ok \"\$arch\" \"\$VERSION\" \"\$out/image-\$arch.tar\" \"\$out/inspect-\$arch.json\" \"\$want\" \"\$got\" \"\$version\" \"\${answered:-000}\") ||" "$1" &&
  ! grep -q "manifests | length" "$1"' _ "$LIB/steps/aihub.sh"
IN=$(DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/installer.sh" 2>&1)
ok 'package-installer.sh：v0.3.0-rc.1 过版本检查（停在下一项：文件不存在）' bash -c '
  out=$(bash "$1/workstation/package-installer.sh" v0.3.0-rc.1 "$2/pi-out" --base "$2/none" --caddy "$2/none" --caddy-source x --channel "$2/none" 2>&1)
  [[ $out == *"is not a file"* && $out != *"VERSION must"* ]]' _ "$APPS" "$T"
ok 'package-installer.sh：v0.3.0-beta.1 → 版本不合规' bash -c '
  out=$(bash "$1/workstation/package-installer.sh" v0.3.0-beta.1 "$2/pi-out" --base "$2/none" --caddy "$2/none" --caddy-source x --channel "$2/none" 2>&1)
  [[ $out == *"VERSION must"* ]]' _ "$APPS" "$T"
ok 'installer（dry-run）：package-installer.sh --base --caddy --caddy-source --channel' bash -c '
  [[ $1 == *"package-installer.sh v0.3.0-dev.26 /w/installer --base /w/host/polyforge-base-0.3.0-dev.26-amd64.tar.zst --caddy /w/caddy/"*"--caddy-source $2 --channel /w/channel-config/channel.json"* ]]' _ "$IN" "$CADDY_SOURCE"

# ---------------------------------------------------------------- the Mac package's UPGRADE.md
UT=$T/templates
mkdir -p "$UT"
printf '# {{PREV}} → {{NEXT}}\n经 {{VIA}}；解压 {{ZIP}}\n' > "$UT/UPGRADE.md"
eq '没有本版本的模板：用通用模板' "$UT/UPGRADE.md" upgrade_template "$UT" 0.3.0-dev.25
printf '# 本版 {{NEXT}}\n' > "$UT/UPGRADE-0.3.0-dev.25.md"
eq '有本版本的模板：用它' "$UT/UPGRADE-0.3.0-dev.25.md" upgrade_template "$UT" 0.3.0-dev.25
eq '其他版本仍用通用模板' "$UT/UPGRADE.md" upgrade_template "$UT" 0.3.0-dev.26
eq '占位符全部替换' $'# 0.3.0-dev.22 → 0.3.0-dev.24\n经 0.3.0-dev.23；解压 p-dev.24-adhoc.zip' \
  render_upgrade "$UT/UPGRADE.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 p-dev.24-adhoc.zip
printf '{{PREV}} {{UNKNOWN}}\n' > "$UT/bad.md"
no '剩下未知占位符：失败' render_upgrade "$UT/bad.md" a b c d
ok 'dev.24 的模板只用已知占位符' render_upgrade "$LIB/templates/UPGRADE-0.3.0-dev.24.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 x.zip
ok '通用模板只用已知占位符' render_upgrade "$LIB/templates/UPGRADE.md" 0.3.0-dev.22 0.3.0-dev.23 0.3.0-dev.24 x.zip
# The manual step quits the installed {{PREV}} app: only the ⌘Q every version has, not a newer app's close or its box.
ok '通用模板的手动升级只写旧版也有的 ⌘Q：不写关闭窗口、不写新版退出框的标题' bash -c '
  grep -q "⌘Q" "$1" && ! grep -qE "关闭窗口|正在保存本机现场" "$1"' _ "$LIB/templates/UPGRADE.md"

# ---------------------------------------------------------------- run directories and env files
SD=$T/sessions
mkdir -p "$SD/20261201T100000Z-286-dev23-aaaa" "$SD/20261202T100000Z-286-dev23-bbbb" "$SD/20261203T100000Z-286-dev23-cccc" \
  "$SD/20261204T100000Z-286-dev24-dddd" "$SD/20261205T100000Z-286-dev23-zzzz"
touch "$SD/20261201T100000Z-286-dev23-aaaa/release.env" "$SD/20261202T100000Z-286-dev23-bbbb/release.env" \
  "$SD/20261204T100000Z-286-dev24-dddd/release.env" "$SD/20261205T100000Z-286-dev23-zzzz/release.env"
eq '最新的、带 release.env 的 dev23 运行' "$SD/20261202T100000Z-286-dev23-bbbb" find_run "$SD" dev23
no '没有 dev25 的运行' find_run "$SD" dev25
ok '新运行目录名形如 <UTC>-286-dev23-<4 hex>' bash -c '[[ $1 =~ ^[0-9]{8}T[0-9]{6}Z-286-dev23-[0-9a-f]{4}$ ]]' _ "$(new_run_name dev23)"
roundtrip() {
  local A='a b' B=$'x\'y"$z' C='' D='/p/q r'
  env_write "$T/rt.env" A B C D
  unset A B C D
  env_load "$T/rt.env"
  [[ $A == 'a b' && $B == $'x\'y"$z' && -z $C && $D == '/p/q r' ]]
}
ok 'env 文件往返（空格、引号、$）' roundtrip
printf 'X=1\nnot a line\n$(touch %s/pwned)\n' "$T" > "$T/odd.env"
ok 'env_load 只读 NAME=value 行' bash -c '. "$1"; env_load "$2"; [[ $X == 1 && ! -e $3 ]]' _ "$LIB/common.sh" "$T/odd.env" "$T/pwned"

# ---------------------------------------------------------------- guards
no '清理前缀不是 pf286-devN-：拒绝（pf286-dev-）' cleanup_prefix pf286-dev-
no '清理前缀为空：拒绝' cleanup_prefix ''
no '清理前缀 pf286-dev-bundle-http：拒绝' cleanup_prefix pf286-dev-bundle-http
no '清理前缀不带横线：拒绝' cleanup_prefix pf286-dev23
no '清理前缀不带横线：拒绝（rc）' cleanup_prefix pf286-rc1
no '清理前缀 pf286-beta1-：拒绝' cleanup_prefix pf286-beta1-
ok 'cleanup_prefix 的守卫认 pf286-rcN-（rc 版本的运行前缀）' bash -c '[[ pf286-rc1- =~ $1 ]] && [[ pf286-dev23- =~ $1 ]] && ! [[ pf286-beta1- =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
ok 'cleanup_prefix 的守卫认演练的运行前缀 pf286-rh-<tag>-，只认本 kit 的形状' bash -c '[[ pf286-rh-rc2- =~ $1 ]] && [[ pf286-rh-dev90- =~ $1 ]] &&
  ! [[ pf286-rh- =~ $1 ]] && ! [[ pf286-rh-beta1- =~ $1 ]] && ! [[ pf286-rhrc2- =~ $1 ]] && ! [[ pf286-rh-rc2 =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
no '清理前缀 pf286-rh-（没有版本）：拒绝' cleanup_prefix pf286-rh-
ok 'cleanup_prefix 的守卫认每种版本的 tag（RC 开发号、桥接版本、正式版及其开发号），不认 dev-bundle-http' bash -c '
  for p in pf286-rc4dev2- pf286-rc3-1- pf286-v0-3-0- pf286-v0-3-0dev1- pf286-rh-rc4dev2-; do [[ $p =~ $1 ]] || { echo "$p"; exit 1; }; done
  ! [[ pf286-dev-bundle-http =~ $1 ]] && ! [[ pf286-v0- =~ $1 ]]' _ "$(sed -n 's/^  \[\[ \$prefix =~ \(.*\) \]\] || die "拒绝清理前缀.*/\1/p' "$LIB/common.sh")"
no '清理前缀 pf286-rh-beta1-：拒绝' cleanup_prefix pf286-rh-beta1-
# (the environment fingerprint asks the engine its version: a read, never a container operation)
ok '被拒的清理前缀一次 docker 也没调' bash -c '! grep -v "^docker version " "$1" 2> /dev/null' _ "$T/docker-calls"
eq '运行上下文缺失：need_context 失败' '' bash -c '. "$1"; need_context' _ "$LIB/common.sh"
no '运行上下文缺失：need_context 退出码非 0' bash -c 'unset MODE; . "$1"; need_context' _ "$LIB/common.sh"

# Signing plumbing: the key reaches the command on stdin only; a dry run prints the key's path, never its content.
mkdir -p "$T/bin"
cat > "$T/bin/node" <<'SH'
#!/usr/bin/env bash
# fake node: records argv, the environment and the sha256 of stdin
printf '%s\n' "$@" > "$FAKE_OUT/argv"
env > "$FAKE_OUT/env"
sha256sum | cut -d ' ' -f1 > "$FAKE_OUT/stdin.sha256"
echo "packaged $3 $4"
SH
chmod +x "$T/bin/node"
printf 'MARKER-%s\n' "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')" > "$T/fake-key.pem"
sign_real() {
  DIST_KEY=$T/fake-key.pem FAKE_OUT=$T PATH=$T/bin:$PATH
  KEY=$DIST_KEY
  export FAKE_OUT PATH
  DRY=0 sign_bundle "$T/sign.log" package.mjs 0.3.0-dev.23 dev2 amd64 || return 1
  [[ $(cat "$T/stdin.sha256") == $(sha256sum "$KEY" | cut -d ' ' -f1) ]] || { echo 'stdin 不是密钥'; return 1; }
  ! grep -qF "$(cat "$KEY")" "$T/argv" "$T/env" "$T/sign.log" || { echo '密钥出现在 argv/env/日志'; return 1; }
  grep -qx 'packaged dev2 amd64' "$T/sign.log"
}
ok '签名：密钥只走 stdin，不进 argv、环境、日志' sign_real
sign_dry() {
  DIST_KEY=$T/fake-key.pem
  local out
  out=$(DRY=1 sign_bundle "$T/sign-dry.log" package.mjs 0.3.0-dev.23)
  [[ $out == *"< $T/fake-key.pem"* && $out != *MARKER-* && ! -e $T/sign-dry.log ]]
}
ok '签名 dry-run：只打印密钥路径，不读不写' sign_dry
no '签名：xtrace 打开时拒绝' bash -c '. "$1"; KEY=$2; set -x; DRY=1 sign_bundle /dev/null x' _ "$LIB/common.sh" "$T/fake-key.pem"

# Dry-run runners print, never run.
dry_runners() {
  local out
  out=$(DRY=1; run touch "$T/never-1"; run_to "$T/never-2" touch "$T/never-3"; run_in "$T" "$T/never-4" touch never-5
        run_from "$T/never-6" "$T/never-7" touch "$T/never-8"; check 'x' false; note hi)
  [[ ! -e $T/never-1 && ! -e $T/never-2 && ! -e $T/never-3 && ! -e $T/never-4 && ! -e $T/never-5 && ! -e $T/never-7 && ! -e $T/never-8 ]] &&
    [[ $out == *'$ touch'* && $out == *'? x'* && $out == *'# hi'* ]]
}
ok 'dry-run 的 run/run_to/run_in/run_from/check 只打印' dry_runners
ok '实跑 run_to 返回命令的退出码' bash -c '. "$1"; DRY=0; run_to /dev/null false; [[ $? == 1 ]]' _ "$LIB/common.sh"

# Snapshot fingerprint: node_modules/out/.cache/test-results and the client's release/ are outside it; any other change
# is drift. The snapshot is a whole checkout (W/source): a tracked directory called release (tools/release,
# workflows/release) is part of it.
SN=$T/snap
mkdir -p "$SN/source/apps/client/src" "$SN/source/apps/client/node_modules/x" "$SN/source/apps/workstation/service" \
  "$SN/source/workflows/release" "$SN/source/node_modules/y"
echo a > "$SN/source/apps/client/src/a.ts"
echo b > "$SN/source/apps/workstation/service/b.ts"
echo w > "$SN/source/workflows/release/workflow.yaml"
echo m > "$SN/source/apps/client/node_modules/x/m.js"
echo y > "$SN/source/node_modules/y/y.js"
ln -s src/a.ts "$SN/source/apps/client/link"
fp=$(fingerprint_snapshot "$SN/source" "$SN")
eq '指纹 = 清单的 sha256' "$fp" bash -c 'sha256sum "$1" | cut -d " " -f1' _ "$SN/source-files.sha256"
eq '清单有 3 个文件（node_modules 不算，workflows/release 算）' 3 bash -c 'wc -l < "$1"' _ "$SN/source-files.sha256"
ok '清单含 workflows/release（名为 release 的跟踪目录）' grep -q '  ./workflows/release/workflow.yaml$' "$SN/source-files.sha256"
eq '符号链接单独记录' 'symlink ./apps/client/link -> src/a.ts' cat "$SN/source-symlinks.txt"
ok '未改动：快照不变' assert_snapshot "$SN"
mkdir -p "$SN/source/apps/client/out" "$SN/source/apps/client/.cache" "$SN/source/apps/client/release"
echo o > "$SN/source/apps/client/out/main.js"; echo c > "$SN/source/apps/client/.cache/c"; echo r > "$SN/source/apps/client/release/r.zip"
echo m2 > "$SN/source/apps/client/node_modules/x/m2.js"
ok '构建产物与依赖不算改动（client 的 release/ 也不算）' assert_snapshot "$SN"
echo changed > "$SN/source/workflows/release/workflow.yaml"
no 'workflows/release 被改：快照变了' assert_snapshot "$SN"
echo w > "$SN/source/workflows/release/workflow.yaml"
echo changed > "$SN/source/apps/client/src/a.ts"
no '源文件被改：快照变了' assert_snapshot "$SN"
ok '漂移清单已写出' test -s "$SN/snapshot-drift.txt"

# ---------------------------------------------------------------- run-desktop-smoke.sh's source copy (fake npm/xvfb-run)
# The snapshot is a workspaces checkout: electron in the root node_modules, the client's node_modules/electron a link
# to it (snapshot_deps), the client's tsconfig extending the root tsconfig.base.json.
RD=$T/rds
mkdir -p "$RD/bin" "$RD/src/node_modules/electron/dist" "$RD/src/apps/client/node_modules" "$RD/src/apps/workstation/kiri"
printf '#!/bin/sh\nexit 0\n' > "$RD/src/node_modules/electron/dist/electron"
ln -s ../../../node_modules/electron "$RD/src/apps/client/node_modules/electron"
echo '{}' > "$RD/src/apps/client/package.json"
echo '{}' > "$RD/src/tsconfig.base.json"
echo 'export {};' > "$RD/src/apps/workstation/kiri/start.mjs"
# npm run test:local needs ../workstation/kiri/start.mjs, as client/test/local-workstation-smoke.mjs reads it, and the
# build the root node_modules (npm's PATH and node's resolution walk up to it) and tsconfig.base.json; build and
# build:web succeed then; anything else is logged.
printf '#!/bin/sh\necho "npm $* @ $(pwd)" >> "%s/npm-calls"\ncase "$2" in build|build:web) test -f ../../tsconfig.base.json && test -x ../../node_modules/electron/dist/electron ;; test:local) test -f ../workstation/kiri/start.mjs ;; esac\n' "$RD" > "$RD/bin/npm"
printf '#!/bin/sh\n[ "$1" = -a ] && shift\nexec "$@"\n' > "$RD/bin/xvfb-run"
chmod +x "$RD/bin/npm" "$RD/bin/xvfb-run" "$RD/src/node_modules/electron/dist/electron"
ok 'run-desktop-smoke：test:local 的源码副本保持仓库布局（apps/client 旁有 apps/workstation，根 node_modules 与 tsconfig.base.json）' \
  env PATH="$RD/bin:$PATH" bash "$LIB/run-desktop-smoke.sh" source "$RD/src/apps/client" "$RD/out" test:local
ok 'run-desktop-smoke：test:local 之前跑了 build 与 build:web（在副本的 apps/client 里）' bash -c '
  grep -qx "npm run build @ $1/out/source/apps/client" "$1/npm-calls" && grep -qx "npm run build:web @ $1/out/source/apps/client" "$1/npm-calls" &&
  grep -qx "npm run test:local @ $1/out/source/apps/client" "$1/npm-calls"' _ "$RD"
ok 'run-desktop-smoke：副本的根 node_modules、client 的 node_modules 是指向快照的链接' bash -c '
  [[ $(readlink "$1/out/source/node_modules") == "$1/src/node_modules" && $(readlink "$1/out/source/apps/client/node_modules") == "$1/src/apps/client/node_modules" ]]' _ "$RD"
ok 'run-desktop-smoke：test:desktop 在副本 client 里找到 node_modules/electron/dist/electron（经链接到根）' \
  env PATH="$RD/bin:$PATH" bash "$LIB/run-desktop-smoke.sh" source "$RD/src/apps/client" "$RD/out2"

# ---------------------------------------------------------------- distribution channel (vm/, steps stage rehearse publish-vm prune-vm)
for s in stage rehearse publish-vm prune-vm; do
  ok "频道步骤脚本存在：$s" test -f "$LIB/steps/$s.sh"
  ok "频道步骤有标题：$s" test "$(step_title "$s")" != '?'
  # In both plans from migration version M on (plan-distribution v2 §8 S3, M-design §6 R row).
  ok "四种发布计划里都有 $s（M 起）" bash -c 'for m in bundle app image full; do [[ " $(. "$1"; plan_for $m) " == *" $2 "* ]] || exit 1; done' _ "$LIB/common.sh" "$s"
done
no '频道：未知频道' dist_check prod prod "$T/test-public.pem"
no '频道：dev 的密钥名必须是 dev' dist_check dev test "$PUBKEY"
ok '频道：dev 用 dev 密钥名' dist_check dev dev "$PUBKEY"
ok '频道：rc 用同一把 dev 密钥' dist_check rc dev "$PUBKEY"
ok '频道：release 用同一把 dev 密钥' dist_check release dev "$PUBKEY"
no '频道：rc 的密钥名不是 rc' dist_check rc rc "$PUBKEY"
no '频道：没有 stable' dist_check stable dev "$PUBKEY"
no '频道：test 不得用正式公钥' dist_check test test "$PUBKEY"
ok '频道：test 用一次性公钥' dist_check test test "$T/test-public.pem"
no '频道：缺 DIST_CHANNEL 时步骤拒绝' env -u DIST_CHANNEL DRY=1 W=/w L=/l VERSION=0.3.0-dev.26 bash "$LIB/steps/stage.sh"
eq '频道 run 名' 1 bash -c '. "$1"; [[ $(channel_run_name test 0.3.0-dev.27) =~ ^[0-9]{8}T[0-9]{6}Z-test-0-3-0-dev-27$ ]] && echo 1' _ "$LIB/common.sh"
CHD=$(DRY=1 DIST_CHANNEL=test DIST_KEY_NAME=test DIST_PUBKEY=$T/test-public.pem DIST_KEY=$T/test-private.pem W=/w L=/l \
  VERSION=0.3.0-dev.26 bash -c 'for s in stage rehearse publish-vm prune-vm; do bash "$1/steps/$s.sh"; done' _ "$LIB" 2>&1)
ok '频道步骤（dry-run）：私钥只以 stdin 交给 stage.mjs，只打印路径' bash -c '
  [[ $1 == *"stage.mjs build "*"< $2 >> /l/stage.log"* && $1 != *PRIVATE* ]]' _ "$CHD" "$T/test-private.pem"
ok '频道步骤（dry-run）：promote --confirm 版本、prune --confirm 清单 sha256' bash -c '
  [[ $1 == *"pub_ssh promote "*" --confirm 0.3.0-dev.26"* && $1 == *"pub_ssh prune test --confirm"* ]]' _ "$CHD"
# The developer list refresh: publish-vm's last action on a public channel, never on test; a failed refresh fails the
# step without undoing the publish, and the rerun of a finished publish (W/channel/published) only retries the refresh.
ok 'publish-vm（dry-run）：test 频道不刷新开发者名单' bash -c '[[ $1 != *refresh-dev-list.sh* ]]' _ "$CHD"
CHDV=$(DRY=1 DIST_CHANNEL=dev DIST_KEY_NAME=dev DIST_PUBKEY=$PUBKEY W=/w L=/l VERSION=0.3.0-dev.26 bash "$LIB/steps/publish-vm.sh" 2>&1)
ok 'publish-vm（dry-run）：公开频道最后刷新开发者名单' bash -c '[[ ${1##*pfc_at} == *"bash $2/refresh-dev-list.sh"* ]]' _ "$CHDV" "$VM_KIT"
DLW=$T/devlist-w
mkdir -p "$DLW/channel" "$DLW/l"
printf '20261210T000000Z-dev-0-3-0-dev-26\n' > "$DLW/channel/run"
printf '{"files":{}}\n' > "$DLW/channel/plan.json"
printf '20261210T000000Z-dev-0-3-0-dev-26 %s\n' "$(sha256sum < "$DLW/channel/plan.json" | cut -d ' ' -f1)" > "$DLW/channel/published"
printf '#!/bin/sh\necho refreshed >> %s/refresh-calls\nexit "${FAKE_REFRESH_RC:-0}"\n' "$DLW" > "$DLW/refresh"
printf '#!/bin/sh\necho "ssh $*" >> %s/ssh-calls\nexit 255\n' "$DLW" > "$T/fakebin/ssh"
chmod +x "$DLW/refresh" "$T/fakebin/ssh"
dl_publish() {   # dl_publish CHANNEL: publish-vm of the finished run in DLW
  local key=dev pub=$PUBKEY
  [[ $1 != test ]] || { key=test pub=$T/test-public.pem; }
  DRY=0 DIST_CHANNEL=$1 DIST_KEY_NAME=$key DIST_PUBKEY=$pub W=$DLW L=$DLW/l VERSION=0.3.0-dev.26 DEVLIST_REFRESH=$DLW/refresh \
    bash "$LIB/steps/publish-vm.sh"
}
dl_only_refresh() {   # the finished run's rerun on a public channel: the refresh once, no VM contact
  rm -f "$DLW/refresh-calls" "$DLW/ssh-calls"
  dl_publish dev && [[ $(cat "$DLW/refresh-calls") == refreshed && ! -e $DLW/ssh-calls ]]
}
dl_refresh_fails() {   # a failed refresh fails the step and says the publish stays
  rm -f "$DLW/refresh-calls"
  ! FAKE_REFRESH_RC=1 dl_publish rc > "$DLW/out" 2>&1 && grep -q '不回退.*--resume publish-vm 只重试刷新' "$DLW/out"
}
dl_test_no_refresh() {
  rm -f "$DLW/refresh-calls"
  dl_publish test && [[ ! -e $DLW/refresh-calls ]]
}
dl_other_marker() {   # a marker of another run or plan: the publish runs (and fails here at the VM), no lone refresh
  rm -f "$DLW/refresh-calls" "$DLW/ssh-calls"
  printf 'x\n' > "$DLW/channel/published"
  ! dl_publish dev && [[ ! -e $DLW/refresh-calls && -s $DLW/ssh-calls ]]
}
ok 'publish-vm 已发布过本次：只刷新开发者名单，不连 VM' dl_only_refresh
ok 'publish-vm 已发布过本次、开发者名单刷新失败 → 本步失败，提示发布不回退、续跑只重试刷新' dl_refresh_fails
ok 'publish-vm 已发布过本次（test 频道）：不刷新' dl_test_no_refresh
ok 'publish-vm：published 标记不是本次（run 或 plan 不同）→ 照常发布，不只刷新' dl_other_marker
rm -f "$T/fakebin/ssh"
ok '开发者名单：VM 写入工具 pf-dev-hashes（格式、上限、原子替换、失败不动原文件）与 vm/refresh-dev-list.sh（AIHub 导出 → VM）' \
  bash "$HERE/channel/dev-list-test.sh"
# Site-only runs (SITEONLY): the plan, the stage script, the guard that keeps everything but site/ files off the VM.
eq 'site 计划' 'stage rehearse publish-vm' plan_for site
eq 'site 的 stage 脚本带 --site-only' 'stage.sh --site-only' step_script stage site
eq 'bundle/full 的 stage 脚本不带参数' 'stage.sh' step_script stage full
ok 'site 的 stage 有自己的标题' bash -c '[[ $1 == *不读私钥* && $2 != *不读私钥* ]]' _ "$(step_title stage site)" "$(step_title stage full)"
SG=$T/siteguard
site_stage() {   # site_stage DIR: a minimal valid site-only stage (one site file)
  rm -rf "$1"; mkdir -p "$1/upload/files/site/verify"
  printf 'x' > "$1/upload/files/site/verify/index.html"
  jq -n '{schema: 1, run: "r", channel: "test", version: "0.3.0-dev.26", items: [{path: "site/verify/index.html", sha256: "s", size: 1}]}' > "$1/upload/PROMOTE.json"
  jq -n '{siteOnly: true, noop: false, pointers: {"site/verify/index.html": "s"}, files: {}}' > "$1/plan.json"
}
sg_edit() { jq "$2" "$SG/$1" > "$SG/edit.json" && mv "$SG/edit.json" "$SG/$1"; }   # sg_edit FILE JQ: edit one file of the stage
site_stage "$SG"
ok 'site_only_guard：只有 site/ 文件 → 通过' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.siteOnly = false'
no 'site_only_guard：不是 site-only 的 stage（常规发布的 plan）→ 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.noop = true'
no 'site_only_guard：noop 的 stage → 拒绝（没什么可发）' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.files["dl/keys/dev.pem"] = {sha256: "s", size: 1}'
no 'site_only_guard：plan.files 不空 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit plan.json '.pointers["dl/channels/dev/index.json"] = "s"'
no 'site_only_guard：plan 里有 index 指针 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.items[0].path = "site/../dl/channels/dev/index.json"'
no 'site_only_guard：PROMOTE.json 里 site/../ 路径 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.items += [{path: "site/a.html", sha256: "s", size: 1}]'
no 'site_only_guard：PROMOTE.json 与 plan 的路径不同 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; mkdir -p "$SG/upload/files/dl/keys"; printf k > "$SG/upload/files/dl/keys/dev.pem"
no 'site_only_guard：upload/files 里有 dl/ 文件 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; ln -s /etc/passwd "$SG/upload/files/site/link"
no 'site_only_guard：upload 里有符号链接 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; rm "$SG/upload/PROMOTE.json"
no 'site_only_guard：没有 PROMOTE.json → 拒绝' site_only_guard "$SG"
# b8: a site-only stage may remove site files (PROMOTE.json remove = plan.json site.remove), even with nothing to upload.
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["site/old.html"]'; sg_edit plan.json '.site = {remove: ["old.html"]}'
ok 'site_only_guard：带删除（remove 与 plan 的 site.remove 一致）→ 通过' site_only_guard "$SG"
rm -rf "$SG/upload/files"; sg_edit upload/PROMOTE.json '.items = []'; sg_edit plan.json '.pointers = {}'
ok 'site_only_guard：只删不传（没有 upload/files）→ 通过' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["dl/channels/dev/index.json"]'; sg_edit plan.json '.site = {remove: ["../dl/channels/dev/index.json"]}'
no 'site_only_guard：remove 里有非主页路径 → 拒绝' site_only_guard "$SG"
site_stage "$SG"; sg_edit upload/PROMOTE.json '.remove = ["site/old.html", "site/other.html"]'; sg_edit plan.json '.site = {remove: ["old.html"]}'
no 'site_only_guard：PROMOTE.json 的 remove 比 plan 的 site.remove 多 → 拒绝' site_only_guard "$SG"
ok 'publish-vm：公网后检查核对删掉的主页文件答 404' grep -q "删除后答 \$code，应为 404" "$LIB/steps/publish-vm.sh"
LIR=$T/li/root   # a mirror (MIRROR=T/li) whose pf-channel root has only the dev index
mkdir -p "$LIR/dl/channels/dev"
jq -n --arg p "$(printf '{"kind":"channel-index","version":"0.3.0-dev.26"}' | base64 -w0)" '{key: "k", payload: $p, signature: "s"}' > "$LIR/dl/channels/dev/index.json"
eq 'live_index_version：线上 index 的版本' 0.3.0-dev.26 live_index_version "$LIR" dev
no 'live_index_version：频道没有 index → 失败' live_index_version "$LIR" stable
no 'dev-release.sh：--pf-artifact 已删除（pf 从发布提交编译）' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --channel dev --pf-artifact "$T" --dry-run
no 'dev-release.sh site：--version 与线上 index 不同 → 拒绝' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --channel dev --version 0.3.0-dev.27 --dry-run
ok 'dev-release.sh site：拒绝原因是版本（镜像目录可读）' bash -c 'out=$(env MIRROR="$1" bash "$2" site --channel dev --version 0.3.0-dev.27 --dry-run 2>&1); [[ $out == *"只能是线上 index 的版本 0.3.0-dev.26"* ]]' _ "$T/li" "$KIT/dev-release.sh"
no 'dev-release.sh site：没有 --channel → 拒绝' env MIRROR="$T/li" bash "$KIT/dev-release.sh" site --dry-run
ok '产品版本规则：生成产物与规则源逐字节一致' node "$KIT/gen-release-order.mjs" --check
ok '产品版本规则：JS 副本和 Python 段的漂移均会被拒，检查不改文件' bash -c '
  set -e
  repo=$1; copy=$2
  files=(tools/release/gen-release-order.mjs packages/shared/src/release-order.mjs apps/workstation/boot/release-order.mjs
    apps/workstation/launcher/release-order.mjs tools/release/vm/files/pf-channel)
  for file in "${files[@]}"; do
    mkdir -p "$copy/${file%/*}"
    cp "$repo/$file" "$copy/$file"
  done
  vm=tools/release/vm/files/pf-channel
  for file in apps/workstation/boot/release-order.mjs "$vm"; do
    if [[ $file == "$vm" ]]; then
      sed -i "s/^MAX_PRODUCT_LENGTH = .*/MAX_PRODUCT_LENGTH = 127/" "$copy/$file"
    else
      printf "\n" >> "$copy/$file"
    fi
    before=$(sha256sum "$copy/$file")
    rc=0; node "$copy/tools/release/gen-release-order.mjs" --check > "$copy/check.log" 2>&1 || rc=$?
    [[ $rc == 1 && $before == "$(sha256sum "$copy/$file")" ]]
    grep -F "$file: generated release order is stale" "$copy/check.log"
    node "$copy/tools/release/gen-release-order.mjs" --write
    cmp "$copy/$file" "$repo/$file"
  done
  node "$copy/tools/release/gen-release-order.mjs" --check' _ "$REPO" "$T/release-order-copy"
ok 'pf-channel 单元测试（promote/prune/revert/status/purge-test/锁/ledger/latest 别名）' python3 -I -W error::ResourceWarning "$HERE/channel/test_pf_channel.py"
ok 'latest 固定地址：真 Caddy + 真 Caddyfile + pf-channel（302/no-cache/404/405、promote/revert 不 reload；netns）' \
  unshare -n sh -c 'ip link set lo up && exec "$@"' netns python3 -I -W error::ResourceWarning "$HERE/channel/test_latest_caddy.py"
ok 'pf-channel-ssh 强制命令：允许清单与拒绝清单' bash "$HERE/channel/test-pf-channel-ssh.sh"
ok 'envelope.mjs 单元测试（V/workstation/channel）' node --test "$APPS/workstation/channel/envelope.test.mjs"
ok 'stage.mjs：bundle-envelope 原样上传、组件进 blobs、site builder 用本次 mac 信封生成主页；site 子命令只上传变了的主页文件；aihub/<arch> 带部署包（含拒绝情形）' \
  bash "$HERE/channel/stage-test.sh"
ok '门 2 的共享 AIHub 检查：存档、部署包、镜像 ID、manifest digest，镜像里与同次 Bundle 内置的 aihub 同一份字节（trust-chain.py --upload）' \
  bash "$HERE/channel/aihub-trust-test.sh"
ok '频道流水线：stage → rehearse → publish-vm → prune-vm（fake VM：强制命令、覆盖拒绝、后检查失败回退 exit 10、续跑、revert、ledger）；只发主页（dry-run diff、发布、无变化、快照回退、拒绝非主页）' \
  bash "$HERE/channel/pipeline-test.sh"
ok 'vm/ 的脚本语法（provision、vm-check、remote-provision、refresh-dev-list、pf-channel-ssh、pf-dev-hashes）' bash -c '
  for f in "$1"/provision.sh "$1"/vm-check.sh "$1"/channel-e2e.sh "$1"/refresh-dev-list.sh "$1"/files/remote-provision.sh "$1"/lib/dummy-items.sh; do bash -n "$f" || exit 1; done
  sh -n "$1/files/pf-channel-ssh" && sh -n "$1/files/pf-dev-hashes" && python3 -I -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$1/files/pf-channel"
  node --check "$1/lib/stage.mjs"' _ "$VM_KIT"

# ---------------------------------------------------------------- the release's Android APK (ARTIFACTS/android/<version>/)
AA=$T/android-artifacts
apk_record() {   # apk_record VERSION [JQ-EDIT]: an APK of random bytes and its android.json
  local d=$AA/android/$1 f=polyforge-android-$1+3-arm64.apk
  mkdir -p "$d"
  head -c 512 /dev/urandom > "$d/$f"
  jq -n --arg f "$f" --arg s "$(sha256sum "$d/$f" | cut -d ' ' -f1)" --argjson n "$(stat -c %s "$d/$f")" \
    '{file:$f, sha256:$s, size:$n, versionCode:3, versionName:"0.3.0-dev.26", minSdk:26, abi:"arm64-v8a", signing:"debug",
      certSha256:"9097144f68c7155c0da5c63069dcbe150bff0e39ed9a2ce7ccc1f5e2fb2eecf1", source:"lanes/AND3/apk/x.apk"}' |
    jq "${2:-.}" > "$d/android.json"
}
eq 'android：没有本版本的 APK → 没有 item' '' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.40' _ "$LIB/common.sh"
apk_record 0.3.0-dev.26
eq 'android：item = android-apk、频道文件名、payload 只含 APK 的字段' \
  "android-apk $AA/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk polyforge-android-0.3.0-dev.26+3-arm64.apk abi,certSha256,minSdk,signing,versionCode,versionName 3 0.3.0-dev.26" \
  env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.26 | jq -r "[.kind, .file, .name, (.payload | keys | join(\",\")), .payload.versionCode, .payload.versionName] | map(tostring) | join(\" \")"' _ "$LIB/common.sh"
eq 'android：别的版本看不到它' '' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.27' _ "$LIB/common.sh"
apk_record 0.3.0-dev.31 '.sha256 = ("0" * 64)'
no 'android：sha256 与记录不同时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.31' _ "$LIB/common.sh"
apk_record 0.3.0-dev.32 '.size = 1'
no 'android：大小与记录不同时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.32' _ "$LIB/common.sh"
apk_record 0.3.0-dev.33 '.versionCode = "3"'
no 'android：versionCode 不是正整数时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.33' _ "$LIB/common.sh"
apk_record 0.3.0-dev.34 '.file = "../x.apk"'
no 'android：文件名不合规时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.34' _ "$LIB/common.sh"
apk_record 0.3.0-dev.35 '.abi = "x86_64"'
no 'android：只发 arm64-v8a' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.35' _ "$LIB/common.sh"
ok 'stage（dry-run）：说明 android item 的来源' bash -c '
  DRY=1 MODE=full DIST_CHANNEL=dev DIST_KEY_NAME=dev DIST_PUBKEY=$2 DIST_KEY=$3 W=/w L=/l VERSION=0.3.0-dev.26 TAG=dev26 PFX=x \
    bash "$1/steps/stage.sh" 2>&1 | grep -F "android/0.3.0-dev.26/android.json"' _ "$LIB" "$T/test-public.pem" "$T/test-private.pem"

# ---------------------------------------------------------------- TESTA: Android cold-start smoke, test-knob audit
# Lody items 1 and 6 (lanes/D26-dist/TESTA): android-smoke runs the x86_64 build of the released APK's source on a fresh
# Redroid; knob-audit proves every test knob registered (lib/knobs.tsv) and inert in the release artefacts.
for s in android-smoke knob-audit; do
  ok "full 有 $s" test "$(idx "$s" "${FP[@]}")" -ge 0
  for before in images installer mac; do
    ok "full：$s 在 $before 之后（要用它的制品）" test "$(idx "$before" "${FP[@]}")" -lt "$(idx "$s" "${FP[@]}")"
  done
  ok "full：$s 在 stage 之前（失败就不签名、不上传）" test "$(idx "$s" "${FP[@]}")" -lt "$(idx stage "${FP[@]}")"
done
# The app plan (SEEDLESS: bundle/app/image release types) ships the Mac app and the APK: both gates must be in it too.
if AP=$(plan_for app 2> /dev/null); then
  read -r -a AP <<< "$AP"
  for s in android-smoke knob-audit; do
    ok "app 有 $s，且在 stage 之前" test "$(idx "$s" "${AP[@]}")" -ge 0 -a "$(idx "$s" "${AP[@]}")" -lt "$(idx stage "${AP[@]}")"
  done
fi
ok 'knob-audit.py 自检（扫描、env/启动参数/启动文件、NSC/manifest 解析、发布包）' python3 -I "$LIB/knob-audit.py" --self-test
ok 'android-smoke.py 自检（badging、证书、APK 条目比较、logcat 崩溃、界面查找、station 启动命令）' python3 -I "$LIB/smoke/android-smoke.py" --self-test
# dev.29 Bundles run station/station.mjs (station/src.ts is a placeholder): the smoke's host starts it the self-tested way.
ok 'android-smoke：主机用 station_argv 启动（station.mjs），不再起 src.ts' bash -c '
  grep -q "subprocess.Popen(station_argv(self.a.station, state)," "$1" && ! grep -q "\"src.ts\")" "$1"' _ "$LIB/smoke/android-smoke.py"
ok 'android-cdp.mjs 语法' node --check "$LIB/smoke/android-cdp.mjs"
ok '指纹不算 SwiftPM 构建产物（.build、.swiftpm）' bash -c '[[ " ${0} " == *" .build "* && " ${0} " == *" .swiftpm "* ]]' "${PRUNE_NAMES[*]}"
ok 'knobs.tsv 覆盖 V 当前产品源码里的全部测试开关（client、workstation、site、android、ios、packages）' \
  python3 -I "$LIB/knob-audit.py" inventory --registry "$LIB/knobs.tsv" client="$APPS/client" workstation="$APPS/workstation" \
  site="$APPS/site" android="$APPS/android" ios="$APPS/ios" packages="$REPO/packages"
KT=$T/knobs
mkdir -p "$KT/ws/service/test" "$KT/ws/boot"
printf 'const a = process.env.PF_NEW_TEST_KNOB;\n' > "$KT/ws/service/x.ts"
printf 'const a = process.env.PF_ONLY_IN_TESTS_TEST;\n' > "$KT/ws/service/test/y.test.ts"
printf 'const b = process.env.PF_ONLY_IN_TESTS_TEST;\n' > "$KT/ws/service/z.test.ts"
printf '# name\tkind\tclass\treach\twhere\tnote\n' > "$KT/empty.tsv"
printf 'PF_NEW_TEST_KNOB\tenv\ttest\tenv\tworkstation/service/x.ts\tfixture\n' > "$KT/reg.tsv"
no 'inventory：产品代码读未登记的测试开关 → 失败' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/empty.tsv" workstation="$KT/ws"
ok 'inventory：登记后通过（测试文件里的开关不算）' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/reg.tsv" workstation="$KT/ws"
printf '// Test knob: tune me\nconst x = 1;\n' > "$KT/ws/boot/new.mjs"
no 'inventory：新文件有测试专用标记而 knobs.tsv 没覆盖 → 失败' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/reg.tsv" workstation="$KT/ws"
printf 'PF_X_TEST\tenv\tnope\tenv\tw/x\tbad class\n' > "$KT/bad.tsv"
no 'knobs.tsv：未知 class → 拒绝' python3 -I "$LIB/knob-audit.py" inventory --registry "$KT/bad.tsv" workstation="$KT/ws"
jq -n '[{Config: {Env: ["PATH=/bin", "PF_LAUNCHER_TEST_BOOTSTRAP=/tmp/evil"], Cmd: ["/x"], Entrypoint: null}}]' > "$KT/inspect-bad.json"
jq -n '[{Config: {Env: ["PATH=/bin", "NODE_ENV=production"], Cmd: ["/opt/polyforge/bootstrap/boot-station.sh"], Entrypoint: ["/e.sh"]}}]' > "$KT/inspect-ok.json"
no 'image-inspect：镜像 Env 设了 PF_LAUNCHER_TEST_BOOTSTRAP（换信任锚）→ 失败' python3 -I "$LIB/knob-audit.py" image-inspect --registry "$LIB/knobs.tsv" "$KT/inspect-bad.json"
ok 'image-inspect：干净的镜像通过' python3 -I "$LIB/knob-audit.py" image-inspect --registry "$LIB/knobs.tsv" "$KT/inspect-ok.json"
mk_image_tar() {   # mk_image_tar OUT ENV-JSON: a docker-save tar (manifest.json + config), zstd
  local d=$T/imgtar
  rm -rf "$d" && mkdir -p "$d"
  jq -n --argjson e "$2" '{config: {Env: $e, Cmd: ["/boot.sh"]}}' > "$d/abc.json"
  jq -n '[{Config: "abc.json", RepoTags: ["x:y"], Layers: []}]' > "$d/manifest.json"
  tar -cf - -C "$d" manifest.json abc.json | zstd -q -o "$1"
}
mk_image_tar "$KT/bad.tar.zst" '["PATH=/bin","PF_BOOT_TEST_SCALE=0.01"]'
mk_image_tar "$KT/ok.tar.zst" '["PATH=/bin","PF_STATION_STATE=/var/lib/polyforge/station"]'
no 'image-tar：发布的镜像 tar 的 config 设了 PF_BOOT_TEST_SCALE → 失败' python3 -I "$LIB/knob-audit.py" image-tar --registry "$LIB/knobs.tsv" "$KT/bad.tar.zst"
ok 'image-tar：干净的镜像 tar 通过' python3 -I "$LIB/knob-audit.py" image-tar --registry "$LIB/knobs.tsv" "$KT/ok.tar.zst"
ok 'launch：V 的 compose.linux.yaml、Mac start.mjs、镜像入口脚本不设也不传测试开关' bash -c '
  for f in compose.linux.yaml kiri/start.mjs kiri/boot-station.sh kiri/enter-station.sh; do
    python3 -I "$1/knob-audit.py" launch --registry "$1/knobs.tsv" "$2/workstation/$f" || exit 1; done
  python3 -I "$1/knob-audit.py" launch --registry "$1/knobs.tsv" "$2/workstation/install-workstation.sh" --own workstation/install-workstation.sh' _ "$LIB" "$APPS"
printf 'services:\n  station:\n    environment:\n      PF_STATION_TAILSCALE_SERVE: http\n' > "$KT/compose.yaml"
no 'launch：compose 设 PF_STATION_TAILSCALE_SERVE（去掉 TLS 的测试开关）→ 失败' python3 -I "$LIB/knob-audit.py" launch --registry "$LIB/knobs.tsv" "$KT/compose.yaml"
# android_snapshot: what android-pin.sh archives and android-smoke builds from.
AS=$T/android-tree
mkdir -p "$AS/app/build/outputs" "$AS/.gradle" "$AS/build/tsbridge" "$AS/build/reports" "$AS/e2e/__pycache__"
printf 'android {}\n' > "$AS/app/build.gradle.kts"
printf 'aar' > "$AS/build/tsbridge/tsbridge.aar"; printf '{}' > "$AS/build/tsbridge/licenses-go.json"
printf 'x' > "$AS/app/build/outputs/old.apk"; printf 'x' > "$AS/.gradle/cache"; printf 'x' > "$AS/e2e/__pycache__/a.pyc"
android_snapshot "$AS" "$T/android-snap"
ok 'android_snapshot：带 tsbridge.aar，不带 app/build、.gradle、build/reports、__pycache__' bash -c '
  [[ -f $1/app/build.gradle.kts && -f $1/build/tsbridge/tsbridge.aar && -f $1/build/tsbridge/licenses-go.json &&
     ! -e $1/app/build && ! -e $1/.gradle && ! -e $1/build/reports && ! -e $1/e2e/__pycache__ ]]' _ "$T/android-snap"
no 'android_snapshot：没有 tsbridge.aar 的目录 → 拒绝' android_snapshot "$T/android-snap/app" "$T/android-snap2"
no 'android-pin.sh：多余参数 → 用法错误' bash "$LIB/android-pin.sh" a b c d e
# minHost (lane SITE6): the oldest host Bundle the APK pairs with, the single `val minHost = "<version>"` line of the
# source tree's app/build.gradle.kts; android-pin.sh records it, android_item signs it into the envelope, the home page
# shows 「主机需 <minHost> 或更新」 only when it is there.
MH=$T/minhost
mh_tree() {   # mh_tree NAME BUILD.GRADLE.KTS-BODY: a V/android-like tree
  mkdir -p "$MH/$1/app" "$MH/$1/build/tsbridge"
  printf '%b' "$2" > "$MH/$1/app/build.gradle.kts"
  printf 'aar' > "$MH/$1/build/tsbridge/tsbridge.aar"; printf '{}' > "$MH/$1/build/tsbridge/licenses-go.json"
}
mh_tree good 'plugins {}\n// oldest host\nval minHost = "0.3.0-dev.26"\nandroid {}\n'
mh_tree stable 'val minHost = "0.4.0"   // a release\n'
mh_tree none 'android {}\n'
mh_tree two 'val minHost = "0.3.0-dev.26"\nval minHost = "0.3.0-dev.27"\n'
mh_tree bad 'val minHost = "dev.26"\n'
mh_tree indented 'android {\n    val minHost = "0.3.0-dev.26"\n}\n'
eq 'android_min_host：读 build.gradle.kts 里唯一一行 val minHost' 0.3.0-dev.26 android_min_host "$MH/good"
eq 'android_min_host：正式版号也行，可带行尾注释' 0.4.0 android_min_host "$MH/stable"
for c in none two bad indented; do no "android_min_host：$c → 拒绝" android_min_host "$MH/$c"; done
no 'android_min_host：没有 build.gradle.kts → 拒绝' android_min_host "$MH/nowhere"
apk_record 0.3.0-dev.36 '.minHost = "0.3.0-dev.26"'
eq 'android：记录有 minHost → payload 带上它' 'abi,certSha256,minHost,minSdk,signing,versionCode,versionName 0.3.0-dev.26' \
  env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.36 | jq -r "[(.payload | keys | join(\",\")), .payload.minHost] | join(\" \")"' _ "$LIB/common.sh"
apk_record 0.3.0-dev.37 '.minHost = "dev.26"'
no 'android：minHost 不是版本号时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.37' _ "$LIB/common.sh"
apk_record 0.3.0-dev.38 '.minHost = 26'
no 'android：minHost 不是字符串时拒绝' env RELEASE_ARTIFACTS="$AA" bash -c '. "$1"; android_item 0.3.0-dev.38' _ "$LIB/common.sh"
# android-pin.sh end to end with fake aapt2/apksigner (ANDROID_BUILD_TOOLS): the APK's own fields plus the tree's minHost.
FBT=$T/fake-build-tools
mkdir -p "$FBT"
printf '#!/bin/sh\necho "package: name='"'"'dev.polyforge.android'"'"' versionCode='"'"'4'"'"' versionName='"'"'0.3.0-dev.27'"'"'"\necho "minSdkVersion:'"'"'26'"'"'"\necho "native-code: '"'"'arm64-v8a'"'"'"\n' > "$FBT/aapt2"
printf '#!/bin/sh\necho "Signer #1 certificate DN: C=US, O=Android, CN=Android Debug"\necho "Signer #1 certificate SHA-256 digest: %s"\n' "$(printf 'c%.0s' {1..64})" > "$FBT/apksigner"
chmod +x "$FBT/aapt2" "$FBT/apksigner"
head -c 700 /dev/urandom > "$MH/app.apk"
MHSHA=$(sha256sum "$MH/app.apk" | cut -d ' ' -f1)
PIN=(env RELEASE_ARTIFACTS="$MH/art" ANDROID_BUILD_TOOLS="$FBT" bash "$LIB/android-pin.sh")
ok 'android-pin.sh：带源码目录 → android.json 记 minHost（来自 build.gradle.kts）' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r .minHost "$1/art/android/0.3.0-dev.27/android.json") == 0.3.0-dev.26 ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.27 "$MHSHA" "$MH/good"
eq 'android-pin.sh → android_item 的 payload 带 minHost' 0.3.0-dev.26 \
  env RELEASE_ARTIFACTS="$MH/art" bash -c '. "$1"; android_item 0.3.0-dev.27 | jq -r .payload.minHost' _ "$LIB/common.sh"
ok 'android-pin.sh：同一 APK 再 pin（不带源码）→ 保留原记录与 minHost' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r .minHost "$1/art/android/0.3.0-dev.27/android.json") == 0.3.0-dev.26 ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.27 "$MHSHA"
no 'android-pin.sh：源码目录没有 val minHost → 拒绝' "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.28 "$MHSHA" "$MH/none"
ok 'android-pin.sh：minHost 读不出时什么都不写' test ! -e "$MH/art/android/0.3.0-dev.28"
ok 'android-pin.sh：不带源码目录 → 没有 minHost（主页不显示主机要求）' bash -c '
  "${@:2}" > /dev/null && [[ $(jq -r "has(\"minHost\")" "$1/art/android/0.3.0-dev.29/android.json") == false ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-dev.29 "$MHSHA"
ok 'android-pin.sh：rc 版本（0.3.0-rc.1）照常存档' bash -c '
  "${@:2}" > /dev/null && [[ -f $1/art/android/0.3.0-rc.1/android.json ]]' _ "$MH" "${PIN[@]}" "$MH/app.apk" 0.3.0-rc.1 "$MHSHA"
no 'android-pin.sh：beta 版本号 → 版本无效' "${PIN[@]}" "$MH/app.apk" 0.3.0-beta.1 "$MHSHA"
ok 'V/android/app/build.gradle.kts 有且只有一行 val minHost（发布用的真实来源）' android_min_host "$APPS/android"
eq 'android-smoke（dry-run）：本版本没有 APK → 不跑' "本版本没有 APK（$AA/android/0.3.0-dev.40/android.json 不存在）：不跑安卓冒烟" \
  env RELEASE_ARTIFACTS="$AA" DRY=0 MODE=full VERSION=0.3.0-dev.40 TAG=dev40 PFX=pf286-dev40- W="$T/w40" L="$T/l40" bash "$LIB/steps/android-smoke.sh"
ASM=$(env RELEASE_ARTIFACTS="$AA" DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/android-smoke.sh" 2>&1)
ok 'android-smoke（dry-run）：说明发布的是 arm64、Redroid 不能原生运行（只能经原生桥翻译），主跑同一源码的 x86_64 构建' bash -c '[[ $1 == *"arm64-v8a"*"x86_64"*"不能在 Redroid 上原生运行"*"二进制翻译"* ]]' _ "$ASM"
ok 'android-smoke（dry-run）：从源码同时构建 arm64 debug 与 x86_64 redroid，先核对同一源码' bash -c '
  [[ $1 == *"./gradlew --offline --no-daemon --console=plain -q :app:assembleDebug :app:assembleRedroid"* &&
     $1 == *"android-smoke.py same-source --release $2/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk --rebuilt /w/android-src/app/build/outputs/apk/debug/app-debug.apk --smoke /w/android-src/app/build/outputs/apk/redroid/app-redroid.apk"* ]]' _ "$ASM" "$AA"
# The budget left is 600 s minus the dry run's own seconds so far: on a loaded machine that is 599 or less.
ok 'android-smoke（dry-run）：本次 Bundle 的 station/web 组件、自己的 Redroid 前缀、10 分钟预算' bash -c '
  [[ $1 =~ "timeout -k 30 "(600|59[0-9])" python3 -I " ]] && [[ $1 == *"unzip -q -o /w/bundle/amd64/components/station.zip -d /w/android-smoke"* &&
     $1 == *"timeout -k 30 "*" python3 -I "*"android-smoke.py run --apk /w/android-src/app/build/outputs/apk/redroid/app-redroid.apk --release-apk $2/android/0.3.0-dev.26/polyforge-android-0.3.0-dev.26+3-arm64.apk --station /w/android-smoke/station --web /w/android-smoke/web --work /w/android-smoke --prefix pf286-smoke-redroid-dev26 --deadline "* ]]' _ "$ASM" "$AA"
KAD=$(env RELEASE_ARTIFACTS="$AA" DRY=1 MODE=full VERSION=0.3.0-dev.26 TAG=dev26 PFX=pf286-dev26- W=/w L=/l bash "$LIB/steps/knob-audit.sh" 2>&1)
ok 'knob-audit（dry-run）：清单扫冻结快照，镜像（inspect + 发布的 tar：Linux 与 Mac 的 base/arm64、两个 AIHub 镜像）、安装包、start.mjs、JS 包、APK 都查' bash -c '
  for want in "inventory --registry $2/knobs.tsv client=/w/source/apps/client workstation=/w/source/apps/workstation site=/w/source/apps/site" \
    "packages=/w/source/packages" "/w/bundle/arm64/components/pf.zip" \
    "image-inspect --registry $2/knobs.tsv --label" "image-tar --registry $2/knobs.tsv --label Linux" "/w/host/polyforge-base-0.3.0-dev.26-amd64.tar.zst" \
    "/w/host/polyforge-base-0.3.0-dev.26-arm64.tar.zst" "/w/aihub/polyforge-aihub-0.3.0-dev.26-arm64.tar.zst" \
    "/w/aihub/polyforge-aihub-0.3.0-dev.26-amd64.tar.zst" "/w/knob-audit/installer/polyforge-host-installer/compose.linux.yaml" \
    "--own workstation/install-workstation.sh" "/w/knob-audit/mac/start.mjs" "/w/bundle/arm64/components/web.zip" "/w/mac-verify-asar/out" \
    "apk --registry $2/knobs.tsv $3/android/0.3.0-dev.26/"; do [[ $1 == *"$want"* ]] || { echo "缺：$want"; exit 1; }; done
  [[ $1 != *"kiri/base/base.tar.zst"* ]] || { echo "还在从 Mac 包里取 base.tar.zst（MACSPLIT 后应用不带镜像）"; exit 1; }' _ "$KAD" "$LIB" "$AA"
# A real knob-audit run (bundle) on a frozen snapshot of its own: the TS pf's packages/ are product sources too, and the
# Bundle's pf component (bin/pf, one node script without an extension) is shipped JS like web and station.
KW=$T/knob-run
mkdir -p "$KW/w/source/apps/workstation/kiri" "$KW/w/source/packages/pf-x/src" "$KW/w/source/packages/pf-x/test" \
  "$KW/w/bundle/amd64/components" "$KW/zip/bin" "$KW/zip/web" "$KW/zip/station"
cp "$APPS/workstation/kiri/enter-station.sh" "$APPS/workstation/kiri/boot-station.sh" "$KW/w/source/apps/workstation/kiri/"
printf 'export const x = 1;\n' > "$KW/w/source/packages/pf-x/src/x.ts"
printf 'const t = process.env.PF_PKG_ONLY_IN_TESTS_TEST;\n' > "$KW/w/source/packages/pf-x/test/x.test.ts"
printf '<!doctype html>\n' > "$KW/zip/web/index.html"; printf 'export const s = 1;\n' > "$KW/zip/station/station.mjs"
printf '#!/opt/polyforge/node/bin/node\nconsole.log(1);\n' > "$KW/zip/bin/pf"
knob_zips() {   # the amd64 components pf.zip, web.zip, station.zip from $KW/zip
  local c
  for c in bin:pf web:web station:station; do
    rm -f "$KW/w/bundle/amd64/components/${c#*:}.zip"
    (cd "$KW/zip" && python3 -I -m zipfile -c "$KW/w/bundle/amd64/components/${c#*:}.zip" "${c%%:*}")
  done
}
knob_run() {   # knob-audit.sh, a real bundle run on $KW/w: its output and exit code
  env RELEASE_ARTIFACTS="$KW/artifacts" MODE=bundle VERSION=0.3.0-dev.30 TAG=dev30 PFX=pf286-dev30- W="$KW/w" L="$KW/l" \
    bash "$LIB/steps/knob-audit.sh" 2>&1
  echo "rc=$?"
}
knob_zips
mkdir -p "$KW/w/aihub"
for a in amd64 arm64; do mk_image_tar "$KW/w/aihub/polyforge-aihub-0.3.0-dev.30-$a.tar.zst" '["PATH=/bin"]'; done
KR=$(knob_run)
ok 'knob-audit（实跑，bundle）：干净的快照与 Bundle 通过，packages/ 与 pf 组件都查到' bash -c '
  [[ $1 == *"rc=0" && $1 == *"PASS inventory"* && $1 == *"Bundle amd64 pf+web+station: 3 个脚本文件"* ]]' _ "$KR"
ok 'knob-audit（实跑，bundle）：两个 AIHub 镜像 tar 都查（发布的字节）' bash -c '
  [[ $1 == *"PASS AIHub 镜像 tar（aihub/arm64，发布的字节） Env"* && $1 == *"PASS AIHub 镜像 tar（aihub/amd64，发布的字节） Env"* ]]' _ "$KR"
mv "$KW/w/aihub/polyforge-aihub-0.3.0-dev.30-arm64.tar.zst" "$KW/aihub-arm64.tar.zst"
KR=$(knob_run)
ok 'knob-audit（实跑，bundle）：bundle 产出 AIHub 镜像 tar，缺了是 FAIL（不是「本模式不产出」的 SKIP）' bash -c '
  [[ $1 != *"rc=0" && $1 == *"FAIL 缺 AIHub 镜像 tar arm64"* && $1 != *"SKIP AIHub"* ]]' _ "$KR"
mv "$KW/aihub-arm64.tar.zst" "$KW/w/aihub/polyforge-aihub-0.3.0-dev.30-arm64.tar.zst"
printf 'export const k = process.env.PF_PKG_NEW_TEST_KNOB;\n' > "$KW/w/source/packages/pf-x/src/knob.ts"
KR=$(knob_run)
ok 'knob-audit（实跑）：packages/ 里读未登记的测试开关 → 失败并指名' bash -c '
  [[ $1 != *"rc=0" && $1 == *"FAIL inventory: packages/pf-x/src/knob.ts 读未登记的测试开关 PF_PKG_NEW_TEST_KNOB"* ]]' _ "$KR"
rm "$KW/w/source/packages/pf-x/src/knob.ts"
printf '#!/opt/polyforge/node/bin/node\nconst k = process.env.PF_PF_NEW_TEST_KNOB;\n' > "$KW/zip/bin/pf"
knob_zips
KR=$(knob_run)
ok 'knob-audit（实跑）：Bundle 的 bin/pf（无扩展名的 node 脚本）含未登记的测试开关名 → 失败并指名' bash -c '
  [[ $1 != *"rc=0" && $1 == *"FAIL Bundle amd64 pf+web+station: bin/pf 含未登记的测试开关名 PF_PF_NEW_TEST_KNOB"* ]]' _ "$KR"
# knob-audit apk (REL2's report wording): a registered component the manifest declares but does not export (S0Activity,
# exported="false") is in the package; only other apps cannot start it, nor reach the bare extras it reads. A fake
# aapt2/apksigner (ANDROID_BUILD_TOOLS) answers for a debuggable arm64 APK whose manifest has MainActivity exported and
# S0Activity not; a registry of three rows (the component, its bare extra, a component the manifest lacks).
KA=$T/knob-apk
mkdir -p "$KA/bt" "$KA/apk/lib/arm64-v8a"
cat > "$KA/bt/aapt2" <<'AAPT'
#!/bin/sh
case "$*" in
  "dump badging "*) echo "package: name='dev.polyforge.android' versionCode='5' versionName='0.3.0-dev.31'"; echo application-debuggable ;;
  "dump xmltree --file AndroidManifest.xml "*) cat <<'XML'
N: android=http://schemas.android.com/apk/res/android (line=2)
  E: manifest (line=2)
    E: application (line=11)
      E: activity (line=20)
        A: http://schemas.android.com/apk/res/android:name(0x01010003)="dev.polyforge.android.MainActivity" (Raw: "dev.polyforge.android.MainActivity")
        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=true
      E: activity (line=30)
        A: http://schemas.android.com/apk/res/android:name(0x01010003)="dev.polyforge.android.S0Activity" (Raw: "dev.polyforge.android.S0Activity")
        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false
XML
  ;;
  *) exit 1 ;;
esac
AAPT
printf '#!/bin/sh\necho "Signer #1 certificate DN: CN=Android Debug, O=Android, C=US"\n' > "$KA/bt/apksigner"
chmod +x "$KA/bt/aapt2" "$KA/bt/apksigner"
printf 'dex\n' > "$KA/apk/classes.dex"; printf 'so' > "$KA/apk/lib/arm64-v8a/libx.so"
(cd "$KA/apk" && python3 -I -m zipfile -c "$KA/app.apk" classes.dex lib)
printf '%s\n' "S0Activity	android-component	debug	run-as	android/app/src/s0/S0Activity.kt	the S0 screen" \
  "url	android-extra	debug	run-as	android/app/src/s0/S0Activity.kt	S0Activity extra" \
  "GoneActivity	android-component	debug	run-as	android/app/src/gone/GoneActivity.kt	not in this build" > "$KA/knobs.tsv"
KAO=$(ANDROID_BUILD_TOOLS=$KA/bt python3 -I "$LIB/knob-audit.py" apk --registry "$KA/knobs.tsv" "$KA/app.apk" 2>&1)
ok 'knob-audit apk：清单里有但未导出的组件报「在包里、未导出」，不再报「不在包里」' bash -c '
  [[ $1 == *"PASS apk: S0Activity（debug）在包里，未导出（exported=false）：其他 App 不能经 intent 触发"* && $1 != *"S0Activity（debug）不在包里"* ]]' _ "$KAO"
ok 'knob-audit apk：未导出组件读的裸 extra 报「在包里，只经未导出的组件」' bash -c '
  [[ $1 == *"PASS apk: url（debug）在包里，只经未导出的组件 S0Activity 读取：其他 App 不能经 intent 触发"* ]]' _ "$KAO"
ok 'knob-audit apk：清单里没有的组件仍报「不在包里」' bash -c '[[ $1 == *"PASS apk: GoneActivity（debug）不在包里"* ]]' _ "$KAO"

# ---------------------------------------------------------------- RELFLOW, RELFLOW2: environment outside the kit
# The kit lives in the monorepo (dev.29): no private key path, VM host or account, mirror, origin or local path of this
# machine; they come from the release config (lib/config.sh). plan-repo §9 P2, every file (docs too, which use
# placeholders): no root-home, workspace or ssh key path. Synthetic values exercise the fixed-string check below.
p2_hits() {   # p2_hits KIT VALUE...: the P2 grep over KIT, the release config's values as fixed strings
  local kit=$1 v
  shift
  : > "$T/p2-values"
  for v; do v=${v%%/*}; v=${v%%:*}; [[ -z $v ]] || printf '%s\n' "$v" >> "$T/p2-values"; done
  (cd "$kit" && grep -rnIE '/roo[t]/|osp-w[s]|\.ss[h]/' --exclude-dir=state --exclude-dir=__pycache__ .
   [[ ! -s $T/p2-values ]] || grep -rnIF -f "$T/p2-values" --exclude-dir=state --exclude-dir=__pycache__ .)
}
p2_clean() { local hits; hits=$(p2_hits "$@"); [[ -z $hits ]] || { printf '%s\n' "$hits"; return 1; }; }
ok 'P2：kit 里（文档也算）没有本机路径、ssh 密钥路径' p2_clean "$KIT"
# The VM helpers are installed byte for byte (the VM, the mirror and the rehearsal run the same file): their comments
# name neither the publishing account nor the hosts, which the release config gives (lib/config.sh).
ok 'VM 的 pf-channel、pf-channel-ssh 注释里没有发布账号名与域名（中性占位）' bash -c '! grep -nE "pfpub|silgrid|polyforge\.[a-z]" "$@"' \
  _ "$VM_KIT/files/pf-channel" "$VM_KIT/files/pf-channel-ssh"

# ---------------------------------------------------------------- KIRI (dev.31): the host container starts privileged
# A host as the Mac app (kiri/start.mjs: --privileged --user 0:0, PF_STATION_USER=0:0, IS_SANDBOX=1) and the Linux installer
# (compose privileged, user 0:0, PF_STATION_USER=0:0: root only, polyforge#321) start one; an older image the smoke keeps on the way its own
# app started it (its image user, unprivileged). smokelib.Station's docker run, with docker replaced by a recorder.
st_args() {   # st_args LEGACY(0|1): the docker run arguments smokelib.Station.start uses
  python3 -I - "$LIB/smoke" "$1" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
import smokelib
seen = []
smokelib.docker = lambda *cmd, **kw: seen.append(cmd) or ('0.0.0.0:1' if cmd[0] == 'port' else 'id')
st = smokelib.Station('n', 'img', 'sv', 'wv', 'net', legacy=sys.argv[2] == '1')
st.start()
print(' '.join(seen[0]))
PY
}
ok 'smokelib.Station：主机按 dev.31 的 Mac 应用的方式起（--privileged --user 0:0、PF_STATION_USER=0:0、IS_SANDBOX=1，与 kiri/start.mjs 相同）' bash -c '
  [[ $1 == *" --privileged --user 0:0 -e PF_STATION_USER=0:0 -e IS_SANDBOX=1 "* && $1 == *" img" ]]' _ "$(st_args 0)"
ok 'smokelib.Station(legacy=True)：老镜像照它当年的方式起（镜像自己的用户，不特权）' bash -c '[[ $1 == *" img" && $1 != *--privileged* && $1 != *"--user 0:0"* && $1 != *PF_STATION_USER* ]]' _ "$(st_args 1)"
ok 'kiri/start.mjs 的启动参数仍是 smokelib 模仿的那组（--privileged --user 0:0、PF_STATION_USER=0:0、IS_SANDBOX=1）' bash -c '
  grep -q "'"'"'--privileged'"'"', '"'"'--user'"'"', stationUser" "$1" && grep -q "^const stationUser = '"'"'0:0'"'"';" "$1" &&
  grep -q "PF_STATION_USER=\${stationUser}\`, '"'"'--env'"'"', '"'"'IS_SANDBOX=1'"'"'" "$1"' _ "$APPS/workstation/kiri/start.mjs"
ok 'msmoke：dev.25 的卷与回退后的老镜像、M（有种子）镜像按老方式起，本版本镜像按 dev.31 的方式' bash -c '
  grep -q "self.station(f.{label}-old., self.a.old_image, state, ws, legacy=True)" "$1" && grep -q "self.station(.ro-back., self.a.old_image, state, ws, legacy=True)" "$1" &&
  grep -q "self.station(.cu., image, state, ws, cj, legacy=bool(a.seed_version))" "$1" && grep -q "Station(name, image, state, workspace, self.net, channel_json=channel, platform=self.a.platform," "$1" &&
  grep -q "legacy=legacy" "$1"' _ "$LIB/smoke/msmoke.py"
ok 'tailscale-e2e：主机按 Linux 安装器的方式起（--privileged --user 0:0，PF_STATION_USER=0:0，只用 root）' bash -c '
  grep -q "def run_host(self, name, volumes, user=PF_LINUX_HOST, origin=PRIMARY):" "$1" &&
  grep -q "^PF_LINUX_HOST = (.--privileged., .--user., .0:0., .-e., .PF_STATION_USER=0:0.)" "$1" &&
  ! grep -q "PF_STATION_USER=1000" "$1"' _ "$LIB/smoke/tailscale-e2e.py"
ok 'ssh-e2e real.ts：装好的主机容器是特权的（安装器的 compose）' grep -q "HostConfig.Privileged" "$LIB/smoke/ssh/real.ts"

# ---------------------------------------------------------------- B7: the VM's daily self-check (dev.31)
# pf-vm-selfcheck against a temp channel root, in a network namespace of its own where a TLS server on 127.0.0.1:443
# serves site.test with a certificate from a test CA (SSL_CERT_FILE: OpenSSL's own variable, honoured under -I); stub
# systemctl (caddy active) and lsattr (the ledger append-only), as the VM would answer.
SC=$T/selfcheck
SCR=$SC/chan   # the temp channel root
mkdir -p "$SCR/dl/channels" "$SC/bin"
printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun\n' > "$SCR/ledger.tsv"
printf '#!/bin/sh\necho active\n' > "$SC/bin/systemctl"
printf '#!/bin/sh\nfor a; do last=$a; done\necho "-----a--------e------- $last"\n' > "$SC/bin/lsattr"
chmod +x "$SC/bin/"*
sc_ssl() { openssl "$@" 2> /dev/null; }
sc_ssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$SC/ca.key" -out "$SC/ca.pem" -days 30 \
  -subj '/CN=selfcheck test CA' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign'
sc_ssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$SC/site.key" -out "$SC/site.csr" -subj '/CN=site.test'
printf 'subjectAltName=DNS:site.test\nextendedKeyUsage=serverAuth\n' > "$SC/ext.cnf"
sc_ssl x509 -req -in "$SC/site.csr" -CA "$SC/ca.pem" -CAkey "$SC/ca.key" -set_serial 0x5c -out "$SC/site.pem" -days 30 -extfile "$SC/ext.cnf"
cat > "$SC/serve.py" <<'PY'
import http.server, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    def reply(self, body):
        self.send_response(200)
        self.send_header('Content-Length', '2')
        self.end_headers()
        if body:
            self.wfile.write(b'ok')
    def do_GET(self): self.reply(True)
    def do_HEAD(self): self.reply(False)
    def log_message(self, *args): pass
srv = http.server.HTTPServer(('127.0.0.1', 443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(f'{sys.argv[1]}/site.pem', f'{sys.argv[1]}/site.key')
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
PY
sc_run() {   # sc_run SITE_HOST: pf-vm-selfcheck beside the TLS server (own netns); its output, then rc=N
  unshare -n sh -c 'ip link set lo up && exec "$@"' netns bash -c '
    python3 -I "$1/serve.py" "$1" & srv=$!
    for _ in $(seq 100); do (exec 3<> /dev/tcp/127.0.0.1/443) 2> /dev/null && break; sleep 0.05; done
    env PATH="$1/bin:$PATH" SSL_CERT_FILE="$1/ca.pem" SITE_HOST="$4" DL_ENABLED=0 MAX_DISK_PCT=100 PF_CHANNEL_ROOT="$1/chan" \
      PF_CHANNEL="$2" PF_VM_CHECK_STATE="$1/last.json" python3 -I "$3"
    rc=$?; kill "$srv"; echo "rc=$rc"' _ "$SC" "$PF_CHANNEL" "$VM_KIT/files/pf-vm-selfcheck" "$1"
}
SCO=$(sc_run site.test 2>&1)
ok 'pf-vm-selfcheck：磁盘、caddy、site.test 的证书（≥14 天）与主页 200、ledger append-only、频道文件 = ledger → 全 PASS，exit 0' bash -c '
  [[ $1 == *"PASS  disk"* && $1 == *"PASS  caddy: active"* && $1 == *"PASS  site site.test: certificate valid "*"GET /: HTTP/1.0 200"* &&
     $1 == *"PASS  ledger"* && $1 == *"PASS  channel files: 0 published files = the ledger"* && $1 == *"rc=0" ]]' _ "$SCO"
ok 'pf-vm-selfcheck：结果整份写进 last.json（schema 1、ok、每项一条）' bash -c 'jq -e ".schema == 1 and .ok == true and (.checks | length) == 5" "$1/last.json"' _ "$SC"
SCO=$(sc_run other.test 2>&1)
ok 'pf-vm-selfcheck：证书不是这个名字 → FAIL 行带 <3>（journal err），exit 1，last.json ok false' bash -c '
  [[ $1 == *"<3>FAIL  site other.test: TLS or request failed"* && $1 == *"rc=1" ]] && jq -e ".ok == false" "$2/last.json"' _ "$SCO" "$SC"
eq 'pf-channel status --json 带上最后一次自检（失败的项名）' '{"failed":["site other.test"],"ok":false,"time":"x"}' bash -c '
  PF_VM_CHECK_STATE=$1/last.json PF_CHANNEL_ROOT=$1/chan python3 -I "$2" status --json | jq -cS ".selfcheck | .time = \"x\""' _ "$SC" "$PF_CHANNEL"
# vm-check.sh's line on it (selfcheck_verdict, from the script itself)
scv() { bash -c 'eval "$(sed -n "/^selfcheck_verdict() {/,/^}/p" "$1")"; selfcheck_verdict "$2" "$3"' _ "$VM_KIT/vm-check.sh" "$@"; }
NOW=$(date -d 2026-12-05T12:00:00Z +%s)
ok 'vm-check：自检 ok 且 26 小时内 → PASS' scv '{"time":"2026-12-05T02:31:00Z","ok":true,"failed":[]}' "$NOW"
eq 'vm-check：自检失败 → FAIL，说出失败项与 journalctl' 'daily self-check failed at 2026-12-05T02:31:00Z: site a, ledger (on the VM: journalctl -u pf-vm-check -p err)' \
  scv '{"time":"2026-12-05T02:31:00Z","ok":false,"failed":["site a","ledger"]}' "$NOW"
no 'vm-check：自检失败 → FAIL' scv '{"time":"2026-12-05T02:31:00Z","ok":false,"failed":["site a"]}' "$NOW"
no 'vm-check：最后一次自检是 3 天前 → FAIL（timer 没在跑）' scv '{"time":"2026-12-02T02:31:00Z","ok":true,"failed":[]}' "$NOW"
no 'vm-check：VM 上还没有自检结果 → FAIL（先 vm/provision.sh）' scv '' "$NOW"
no 'vm-check：自检结果读不了 → FAIL' scv '{"error":"x: bad"}' "$NOW"
ok 'vm-check：查 pf-vm-selfcheck 与 kit 相同，并打一行每日自检' bash -c 'grep -q "pf-vm-selfcheck installed = kit" "$1" && grep -q "selfcheck_verdict \"\$(jq -c" "$1"' _ "$VM_KIT/vm-check.sh"
ok 'systemd：pf-vm-check.service 以发布账号只读跑 pf-vm-selfcheck（StateDirectory、ProtectSystem=strict），timer 每天一次且补跑' bash -c '
  grep -qx "User=__PUB_USER__" "$1" && grep -qx "ExecStart=/usr/local/bin/pf-vm-selfcheck" "$1" && grep -qx "StateDirectory=pf-vm-check" "$1" &&
  grep -qx "ProtectSystem=strict" "$1" && grep -qx "EnvironmentFile=/etc/pf-vm-check.env" "$1" && grep -qx "Type=oneshot" "$1" &&
  grep -qx "OnCalendar=\*-\*-\* 02:30:00 UTC" "$2" && grep -qx "Persistent=true" "$2" && grep -qx "WantedBy=timers.target" "$2"' \
  _ "$VM_KIT/files/pf-vm-check.service.tmpl" "$VM_KIT/files/pf-vm-check.timer"
ok 'remote-provision.sh：装 pf-vm-selfcheck、按发布账号渲染 unit、写 env、enable --now timer、立即跑一次（失败不中断 provision）' bash -c '
  grep -q "install -m 0755 \"\$STAGE_DIR/pf-vm-selfcheck\" /usr/local/bin/pf-vm-selfcheck" "$1" && grep -q "s/__PUB_USER__/\$PUB_USER/" "$1" &&
  grep -q "/etc/pf-vm-check.env" "$1" && grep -q "systemctl enable --now pf-vm-check.timer" "$1" && grep -q "systemctl start pf-vm-check.service ||" "$1"' _ "$VM_KIT/files/remote-provision.sh"
ok 'provision.sh：四个 helper（含 pf-vm-selfcheck、pf-dev-hashes）装好后与 kit 逐字节比对' grep -q '^for f in pf-channel pf-channel-ssh pf-vm-selfcheck pf-dev-hashes; do' "$VM_KIT/provision.sh"
# can_hardlink (rehearse's choice between cp -al and a full copy, polyforge#337, rc.1): a probe link, not st_dev; two
# mounts of one filesystem (a bind mount) share st_dev and still refuse link() with EXDEV.
HL=$T/hardlink
mkdir -p "$HL/src/d" "$HL/dst" "$HL/empty" "$HL/bind"
printf x > "$HL/src/d/f"
hl_same() { can_hardlink "$HL/src" "$HL/dst" && [[ -z $(ls -A "$HL/dst") ]]; }
ok 'can_hardlink：同一挂载点 → 能链（探针链接已删）' hl_same
no 'can_hardlink：源目录没有文件 → 不链（无从探测）' can_hardlink "$HL/empty" "$HL/dst"
ok 'can_hardlink：bind mount 造的另一挂载点（同 st_dev）→ 不链，目标目录不留探针' unshare -m bash -c '
  . "$1"; mount --bind "$2/bind" "$2/bind" || exit 1
  [[ $(stat -c %d "$2/src") == "$(stat -c %d "$2/bind")" ]] && ! can_hardlink "$2/src" "$2/bind" && [[ -z $(ls -A "$2/bind") ]]' _ "$LIB/common.sh" "$HL"
# provision's dl decision (polyforge#337, rc.1): only "dig answered and the answer is not VM_IP" turns dl off; no dig, a
# failed query or no answer stops before anything reaches the VM (a new host had no dig: dl was silently dropped from
# the Caddyfile). PATH is a copy of the system's without dig plus fakes: ssh-keyscan/ssh-keygen pass the host key pin,
# ssh logs and fails (no case reaches a VM); dig, when a case puts one in, answers as told.
PV=$T/provision
mkdir -p "$PV/sys" "$PV/fake"
for f in /usr/local/bin/* /usr/bin/* /bin/*; do [[ ${f##*/} == dig || -e $PV/sys/${f##*/} ]] || ln -s "$f" "$PV/sys/${f##*/}"; done
printf '#!/bin/sh\nexit 0\n' > "$PV/fake/ssh-keyscan"
printf '#!/bin/sh\necho "256 SHA256:pvtest x (ED25519)"\n' > "$PV/fake/ssh-keygen"
printf '#!/bin/sh\necho "ssh $*" >> "%s/ssh-calls"\nexit 1\n' "$PV" > "$PV/fake/ssh"
chmod +x "$PV/fake/"*
: > "$PV/pub-key"
: > "$PV/devlist-key"
pv() {   # pv DIG-SCRIPT|-: provision.sh's output (rc on the last line); - = no dig on PATH
  rm -rf "$PV/dig" "$PV/ssh-calls"; mkdir -p "$PV/dig"
  [[ $1 == - ]] || { printf '#!/bin/sh\n%s\n' "$1" > "$PV/dig/dig"; chmod +x "$PV/dig/dig"; }
  env -i PATH="$PV/fake:$PV/dig:$PV/sys" HOME="$PV" PF_RELEASE_CONFIG="$PF_RELEASE_CONFIG" SSH_ALLOW_FROM=198.51.100.0/24 \
    VM_HOSTKEY=SHA256:pvtest ROOT_KEY_FILE="$PV/root-key" PUB_KEY_FILE="$PV/pub-key" DEVLIST_KEY_FILE="$PV/devlist-key" DL_HOST=dl.example.test \
    bash "$VM_KIT/provision.sh" 2>&1
  echo "rc=$?"
}
pv_stops() {   # pv_stops DIG-SCRIPT|- WORD: provision stops, says WORD, never prints a dl decision, never runs ssh
  local out
  out=$(pv "$1")
  [[ $out != *rc=0 && $out == *"$2"* && $out != *"dl enabled"* && ! -e $PV/ssh-calls ]] || { printf '%s\n' "$out"; return 1; }
}
pv_dl() {   # pv_dl DIG-SCRIPT 0|1: provision decides "dl enabled: N" (then the fake ssh stops it)
  local out
  out=$(pv "$1")
  [[ $out == *"dl enabled: $2"* ]] || { printf '%s\n' "$out"; return 1; }
}
ok 'provision.sh：PATH 里没有 dig → 停下并说明，不判 dl 不可用、不连 VM' pv_stops - dig
ok 'provision.sh：dig 查询失败（非 0 退出）→ 停下，不判 dl 不可用' pv_stops 'exit 9' dig
ok 'provision.sh：dig 没有回答 → 停下，不判 dl 不可用' pv_stops 'exit 0' dl.example.test
ok 'provision.sh：dig 答的不是 VM_IP → dl enabled: 0' pv_dl 'echo 203.0.113.9' 0
ok 'provision.sh：dig 答 VM_IP（CNAME 之后的最后一行）→ dl enabled: 1' pv_dl 'echo edge.example.test.; echo 192.0.2.10' 1
# ---------------------------------------------------------------- B6: rebuild a VM from the mirror (dev.31)
ok 'root-ssh.sh：root 的 ssh 只信钉住的主机公钥（自己的 known_hosts、不读用户 ssh 配置与 agent）' bash -c '
  grep -q -- "-F /dev/null" "$1" && grep -q "UserKnownHostsFile=\$VM_KNOWN_HOSTS" "$1" && grep -q "StrictHostKeyChecking=yes" "$1" &&
  grep -q "IdentityAgent=none" "$1" && grep -q "\[ \"\$got\" = \"\$VM_HOSTKEY\" \]" "$1"' _ "$VM_KIT/lib/root-ssh.sh"
ok 'provision.sh 与 restore-from-mirror.sh 都先 vm_root_ssh 再用 ssh_root' bash -c '
  for f; do a=$(grep -n "^vm_root_ssh$" "$f" | cut -d: -f1); b=$(grep -n "\"\${ssh_root\[@\]}\"" "$f" | head -n 1 | cut -d: -f1)
    [[ -n $a && -n $b ]] && (( a < b )) || exit 1; done' _ "$VM_KIT/provision.sh" "$VM_KIT/restore-from-mirror.sh"
RR=$T/rr
rr_root() {   # rr_root DIR: what provision leaves on a new VM (ledger header, empty channel directories, the placeholder page)
  mkdir -p "$1/dl/channels" "$1/pointers" "$1/latest" "$1/site" "$1/incoming"
  printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun\n' > "$1/ledger.tsv"
  printf 'placeholder\n' > "$1/site/index.html"
}
rr_check() { PF_CHANNEL_ROOT=$1 PUB_USER=pfpub MODE=check bash "$VM_KIT/files/remote-restore.sh"; }
rr_root "$RR/fresh"
ok 'remote-restore.sh check：刚 provision 的 VM（空 ledger、没有频道文件）→ fresh' rr_check "$RR/fresh"
rr_root "$RR/rows"; printf 'dl/x\t%s\tblob\t-\tt\t-\tr\n' "$(printf 'a%.0s' {1..64})" >> "$RR/rows/ledger.tsv"
no 'remote-restore.sh check：ledger 有行 → 拒绝（重建从不覆盖频道）' rr_check "$RR/rows"
rr_root "$RR/files"; mkdir -p "$RR/files/dl/channels/dev/mac"; printf x > "$RR/files/dl/channels/dev/mac/a.zip"
no 'remote-restore.sh check：dl/channels 有文件 → 拒绝' rr_check "$RR/files"
no 'remote-restore.sh check：没有 ledger（没 provision）→ 拒绝' rr_check "$RR/nothing"
no 'remote-restore.sh：坏的发布账号名 → 拒绝' env PF_CHANNEL_ROOT="$RR/fresh" PUB_USER='x;y' MODE=check bash "$VM_KIT/files/remote-restore.sh"
mkdir -p "$T/p2-probe/lib"
printf 'stage=%s/pf-provision\n' "/roo""t" > "$T/p2-probe/lib/a.sh"; printf 'host 192.0.2.77\n' > "$T/p2-probe/lib/b.md"
eq 'P2 的检查能查出本机路径与配置里的地址（探针）' 2 bash -c 'wc -l <<< "$1"' _ "$(p2_hits "$T/p2-probe" 192.0.2.77/32)"
# The code (docs and the two VM-side programs aside: their bytes must equal the VM's installed copies, vm-check and
# preflight compare them) names no publishing account, key file or channel host either.
ok 'kit 代码里没有发布账号、发布私钥文件名、频道域名（取自发布配置）' bash -c '
  printf "%s\n" "${@:3}" | grep . > "$2/code-values"
  hits=$(cd "$1" && grep -rnIF -f "$2/code-values" --exclude-dir=state --exclude-dir=__pycache__ --exclude="*.md" \
    --exclude=SOURCES.txt --exclude=pf-channel --exclude=pf-channel-ssh --exclude=run-tests.sh .)
  [[ -z $hits ]] || { printf "%s\n" "$hits"; exit 1; }' _ "$KIT" "$T" "$PUB_USER" "${PUB_SSH_KEY##*/}" "${DL_ORIGIN#https://}" "${SITE_ORIGIN#https://}"
ok '配置模板与 config.sh 的键一致（必需 + 可选，每个一次，没有别的）' bash -c '. "$1"
  [[ $(sed -n "s/^\(PF_RELEASE_[A-Z0-9_]*\)=.*/\1/p" "$2" | LC_ALL=C sort) == "$(printf "%s\n" "${RELEASE_CONFIG_REQUIRED[@]}" "${RELEASE_CONFIG_OPTIONAL[@]}" | LC_ALL=C sort)" ]]' \
  _ "$LIB/config.sh" "$KIT/config/release.env.example"
ok '配置模板只有占位符（每个值都是 <…>，读它会报占位符）' bash -c '
  ! grep -vE "^(#|$)" "$1/config/release.env.example" | grep -vE "^PF_RELEASE_[A-Z0-9_]+=<[^<>]+>$" | grep -q . &&
  ! PF_RELEASE_CONFIG=$1/config/release.env.example bash -c ". \"\$1\"; release_config_load" _ "$1/lib/config.sh" 2> /dev/null' _ "$KIT"
cfg_case() {   # cfg_case FILE-CONTENT [MODE]: release_config_load on a temp file with that content; its stderr on stdout
  local f=$T/cfg-case.env
  printf '%s\n' "$1" > "$f"
  chmod "${2:-600}" "$f"
  PF_RELEASE_CONFIG=$f bash -c '. "$1"; release_config_load' _ "$LIB/config.sh" 2>&1
}
CFG_OK=$(cat "$T/release.env")
ok '配置：本测试用的配置能读' cfg_case "$CFG_OK"
no '配置：文件不存在 → 报错并给出模板路径' bash -c 'PF_RELEASE_CONFIG=$1/none.env bash -c ". \"\$1\"; release_config_load" _ "$2"' _ "$T" "$LIB/config.sh"
ok '配置：文件不存在的报错写出 install -D 命令与模板' bash -c 'out=$(PF_RELEASE_CONFIG=$1/none.env bash -c ". \"\$1\"; release_config_load" _ "$2" 2>&1); [[ $out == *"install -D -m 600 "*"/config/release.env.example $1/none.env"* ]]' _ "$T" "$LIB/config.sh"
no '配置：缺必需的键' cfg_case "$(grep -v '^PF_RELEASE_VM_HOST=' <<< "$CFG_OK")"
CFG_OUT=$(cfg_case "$(grep -vE '^PF_RELEASE_(VM_HOST|MIRROR)=' <<< "$CFG_OK")")
ok '配置：缺键时一次列出全部缺的键' bash -c '[[ $1 == *"缺 PF_RELEASE_MIRROR"* && $1 == *"缺 PF_RELEASE_VM_HOST"* ]]' _ "$CFG_OUT"
no '配置：未知的键（拼错）' cfg_case "$CFG_OK"$'\nPF_RELEASE_VM_HOTS=1.2.3.4'
no '配置：重复的键' cfg_case "$CFG_OK"$'\nPF_RELEASE_VM_HOST=192.0.2.11'
cfg_with() { grep -v "^${1%%=*}=" <<< "$CFG_OK"; printf '%s\n' "$1"; }   # cfg_with KEY=VALUE: the test config with that line instead
no '配置：占位符没换' cfg_case "$(cfg_with 'PF_RELEASE_MIRROR=<absolute path>')"
# shellcheck disable=SC2016  # a literal $HOME is the case
no '配置：值里有 $（不展开变量）' cfg_case "$(cfg_with 'PF_RELEASE_MIRROR=$HOME/m')"
no '配置：路径不是绝对路径' cfg_case "$(cfg_with PF_RELEASE_MIRROR=mirror)"
no '配置：origin 带路径' cfg_case "$(cfg_with PF_RELEASE_DL_ORIGIN=https://dl.example/channels)"
no '配置：组可写的文件' cfg_case "$CFG_OK" 664
eq '配置：~/ 展开成 HOME，引号去掉一层' "$HOME/m x" bash -c 'printf "%s\n" "$1" | sed "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=\"~/m x\"#" > "$2/q.env"; chmod 600 "$2/q.env"
  PF_RELEASE_CONFIG=$2/q.env bash -c ". \"\$1\"; release_config_load && printf %s \"\$PF_RELEASE_MIRROR\"" _ "$3"' _ "$CFG_OK" "$T" "$LIB/config.sh"
CFG_NOLEGACY=$(grep -v '^PF_RELEASE_LEGACY_ORIGIN=' <<< "$CFG_OK")
ok '配置：没有 PF_RELEASE_LEGACY_ORIGIN 也能读（旧频道退役）' cfg_case "$CFG_NOLEGACY"
ok '配置：还写着 PF_RELEASE_LEGACY_ORIGIN 不报错，也不读进变量（同一份配置还给 dev.31 的发布工具用）' bash -c '
  printf "%s\nPF_RELEASE_LEGACY_ORIGIN=http://192.0.2.66:8080\n" "$1" > "$2/legacy.env"; chmod 600 "$2/legacy.env"
  PF_RELEASE_CONFIG=$2/legacy.env bash -c ". \"\$1\"; release_config_load && [[ -z \${PF_RELEASE_LEGACY_ORIGIN:-} ]]" _ "$3"' \
  _ "$CFG_NOLEGACY" "$T" "$LIB/config.sh"
eq '配置：common.sh 的 VM、账号、私钥、镜像目录都来自配置' "192.0.2.10 pubtest $T/no-pub-key $T/no-signing-key.pem $T/no-mirror $T/no-state" \
  bash -c '. "$1"; echo "$VM_IP $PUB_USER $PUB_SSH_KEY $KEY $MIRROR $STATE_DIR"' _ "$LIB/common.sh"
eq '配置：pub_ssh 用配置的账号与主机' "pubtest@192.0.2.10 ping" bash -c '. "$1"; ssh() { for a; do :; done; printf "%s %s\n" "${@: -2:1}" "${@: -1}"; }; pub_ssh ping' _ "$LIB/common.sh"
no '配置有错时 common.sh 停下（不带默认值继续）' bash -c 'PF_RELEASE_CONFIG=$1/none.env; export PF_RELEASE_CONFIG; . "$2"; echo reached' _ "$T" "$LIB/common.sh"

# ---------------------------------------------------------------- RELFLOW A+B: the six security gates as one step
ok '门 1 扫描器自测：临时密钥藏在 zip>gzip>zstd>tar 与全零大文件里能查出，另一把查不出；缓存只按自己的密钥回放' \
  python3 -I "$LIB/gates/secret-scan.py" --self-test
ok '门 1 扫描器病态输入：8 MiB 的换行、空白、CRLF、长串、随机、无 END 的 PEM 头、Bearer/sk 洪水，每类规则 < 0.5 s CPU' \
  python3 -I "$LIB/gates/secret-scan.py" --fuzz 0.5
ok '门 1 白名单格式正确（类别、sha:16 位、理由）' bash -c '. "$1"; printf x > "$2/allow-probe"; openssl genpkey -algorithm ed25519 -out "$2/allow-k.pem" 2> /dev/null
  python3 -I "$3" --allow "$4" "$2/allow-probe" < "$2/allow-k.pem" > /dev/null' _ "$LIB/common.sh" "$T" "$LIB/gates/secret-scan.py" "$LIB/gates/secret-allow.tsv"
# scan_with_key: the key on stdin only (as sign_bundle)
cat > "$T/bin/python3" <<'SH'
#!/usr/bin/env bash
# fake python3: records argv, the environment and the sha256 of stdin
printf '%s\n' "$@" > "$FAKE_OUT/scan-argv"
env > "$FAKE_OUT/scan-env"
sha256sum | cut -d ' ' -f1 > "$FAKE_OUT/scan-stdin.sha256"
echo "summary: fake"
SH
chmod +x "$T/bin/python3"
scan_real() {
  DIST_KEY=$T/fake-key.pem FAKE_OUT=$T PATH=$T/bin:$PATH
  export FAKE_OUT PATH
  DRY=0 scan_with_key "$T/scan.log" --cache /c some-file || return 1
  [[ $(cat "$T/scan-stdin.sha256") == $(sha256sum "$DIST_KEY" | cut -d ' ' -f1) ]] || { echo 'stdin 不是密钥'; return 1; }
  ! grep -qF "$(cat "$DIST_KEY")" "$T/scan-argv" "$T/scan-env" "$T/scan.log" || { echo '密钥出现在 argv/env/日志'; return 1; }
  grep -qx -- '--cache' "$T/scan-argv"
}
ok '门 1：私钥只经 stdin 给扫描器，不进 argv、环境、日志' scan_real
no '门 1：xtrace 打开时拒绝读私钥' bash -c '. "$1"; DIST_KEY=$2; set -x; DRY=1 scan_with_key /dev/null x' _ "$LIB/common.sh" "$T/fake-key.pem"
GD=$(DRY=1 MODE=full VERSION=0.3.0-dev.28 TAG=dev28 PFX=pf286-dev28- W=/w L=/l DIST_CHANNEL=dev DIST_KEY_NAME=dev \
  RELEASE_ARTIFACTS="$T/ga" bash "$LIB/steps/gates.sh" 2>&1)
ok 'gates（dry-run，full）：自测 → 扫描（缓存、白名单、key id、私钥只走 stdin）→ 信封 → 两个镜像、app.asar、install-mac.sh → vm-check' bash -c '
  for want in "secret-scan.py --self-test" "secret-scan.py --cache $3/scan-cache --allow $2/gates/secret-allow.tsv --expect-key-id $4 --jobs" \
    "< $5 >> /w/gates/gate1-scan.log" "envelopes.mjs /w/source/apps/workstation/channel/envelope.mjs" \
    "--linux-image /w/channel/upload/files/dl/channels/dev/base/amd64/polyforge-base-0.3.0-dev.28-amd64.tar.zst" \
    "--mac-image /w/channel/upload/files/dl/channels/dev/base/arm64/polyforge-base-0.3.0-dev.28-arm64.tar.zst" \
    "--mac-zip /w/channel/upload/files/dl/channels/dev/mac/Polyforge-0.3.0-dev.28-arm64.zip" "--install-mac /w/channel/upload/files/site/install-mac.sh" \
    "--stage0 2" "check_apk_hooks.py --owner" "vm-check.sh" "门 3 测试开关" "门 6 无种子镜像"; do
    [[ $1 == *"$want"* ]] || { echo "缺：$want"; exit 1; }; done
  [[ $1 != *PRIVATE* ]]' _ "$GD" "$LIB" "$STATE_DIR" "$(key_id "$PUBKEY" dev)" "$KEY"
GDB=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.28 TAG=dev28 PFX=pf286-dev28- W=/w L=/l DIST_CHANNEL=dev DIST_KEY_NAME=dev bash "$LIB/steps/gates.sh" 2>&1)
ok 'gates（dry-run，dev2 冻结）：full 与 bundle 都不再查老格式双发件 W/release/dev2' bash -c '[[ $1 != *"/w/release/dev2/"* && $2 != *"/w/release/dev2/"* ]]' _ "$GD" "$GDB"
ok 'gates（dry-run，bundle）：没有镜像、Mac 包和 APK 要查' bash -c '[[ $1 != *"--linux-image"* && $1 != *"--mac-image"* && $1 != *"--mac-zip"* && $1 != *check_apk_hooks* && $1 == *"secret-scan.py --cache"* ]]' _ "$GDB"
ok 'gates（dry-run，full 与 bundle）：门 2 对上传查共享 AIHub 与同次 Bundle 同源（trust-chain.py --upload，polyforge#302）' bash -c '
  [[ $1 == *"trust-chain.py"*"--upload /w/channel/upload/files"* && $2 == *"trust-chain.py"*"--upload /w/channel/upload/files"* ]]' _ "$GD" "$GDB"
# A real gates run on a fake upload: the test channel, a throwaway key pair as the signing key, a stub vm-check.
GT=$T/gates
GTM=$GT/mirror/root   # the fake mirror's pf-channel root (common.sh MIRROR_ROOT of GT/release.env)
mkdir -p "$GT/keys" "$GTM/dl/keys" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64" "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256" "$GT/w/knob-audit" "$GT/w/source/apps/workstation/channel" "$GT/l"
openssl genpkey -algorithm ed25519 -out "$GT/keys/private.pem" 2> /dev/null && chmod 600 "$GT/keys/private.pem"
openssl pkey -in "$GT/keys/private.pem" -pubout -out "$GT/keys/public.pem" 2> /dev/null
cp "$GT/keys/public.pem" "$GTM/dl/keys/test.pem"
cp "$APPS/workstation/channel/envelope.mjs" "$GT/w/source/apps/workstation/channel/"
sed -e "s#^PF_RELEASE_STATE_DIR=.*#PF_RELEASE_STATE_DIR=$GT/state#" -e "s#^PF_RELEASE_MIRROR=.*#PF_RELEASE_MIRROR=$GT/mirror#" "$T/release.env" > "$GT/release.env"
chmod 600 "$GT/release.env"
printf '#!/bin/sh\necho "PASS  stub vm-check"\nexit "${STUB_VM_RC:-0}"\n' > "$GT/vm-check.sh"
python3 -I -c 'import zipfile, sys; z = zipfile.ZipFile(sys.argv[1], "w"); z.writestr("station/app.js", "console.log(1)\n" * 5000); z.close()' "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/blob.zip"
printf '{"schema":1,"kind":"bundle","channel":"test","version":"0.0.1-dev.1","published":"2026-12-03T00:00:00Z"}' > "$GT/payload.json"
node "$APPS/workstation/channel/envelope.mjs" sign --name test "$GT/payload.json" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json" < "$GT/keys/private.pem" > /dev/null
printf '{"items":[]}\n' > "$GT/w/channel/upload/PROMOTE.json"
printf 'PASS inventory\nWARN apk debug\n' > "$GT/w/knob-audit/report.txt"
printf '# step\trc\tstarted\tended\tlog\nknob-audit\t0\tx\tx\t-\n' > "$GT/w/steps.tsv"
gates_run() {   # gates_run: the gates step on GT/w (env as dev-release.sh exports it)
  env PF_RELEASE_CONFIG="$GT/release.env" RELEASE_VM_CHECK="$GT/vm-check.sh" DRY=0 MODE=bundle VERSION=0.0.1-dev.1 TAG=dev1 PFX=pf286-dev1- \
    W="$GT/w" L="$GT/l" DIST_CHANNEL=test DIST_KEY_NAME=test DIST_KEY="$GT/keys/private.pem" DIST_PUBKEY="$GT/keys/public.pem" \
    bash "$LIB/steps/gates.sh"
}
gates_run > "$GT/run1.out" 2>&1
GT_RC=$?
# The two real runs keep their output in T (gone after the run): a failure prints its last 40 lines (GATESPEED: they
# went red once at load 31 with nothing to tell why).
ok 'gates：干净的上传 → 0；报告每门一行（4、6 本次没有 → SKIP）' bash -c '[[ $1 == 0 ]] && grep -q "^PASS  门 1" "$2" && grep -q "^PASS  门 2" "$2" &&
  grep -q "^PASS  门 3" "$2" && grep -q "^SKIP  门 4" "$2" && grep -q "^PASS  门 5" "$2" && grep -q "^SKIP  门 6" "$2" ||
  { echo "gates 退出码 $1；run1.out 末尾："; tail -n 40 "$3"; exit 1; }' _ "$GT_RC" "$GT/w/gates/report.txt" "$GT/run1.out"
gates_run > "$GT/run2.out" 2>&1
GT_RC=$?
ok 'gates：再跑一次，内容没变 → 扫描从缓存回放' bash -c '[[ $1 == 0 ]] && grep -Eq "cache [1-9][0-9]* archives" "$2/w/gates/gate1-scan.log" ||
  { echo "gates 退出码 $1；run2.out 末尾："; tail -n 40 "$2/run2.out"; exit 1; }' _ "$GT_RC" "$GT"
python3 -I -c '
import base64, sys, zipfile
der = base64.b64decode(b"".join(l for l in open(sys.argv[1], "rb").read().splitlines() if not l.startswith(b"-----")))
z = zipfile.ZipFile(sys.argv[2], "w"); z.writestr("station/leak.bin", b"x" * 100 + der[16:] + b"y" * 100); z.close()' "$GT/keys/private.pem" "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/leak.zip"
gates_run > "$GT/run3.out" 2>&1
GT_RC=$?
ok 'gates：上传里藏着签名私钥的 seed → 失败，门 1 FAIL，命中写出路径' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 1" "$2/report.txt" &&
  grep -q "BLOCK	devkey-seed-raw	.*leak.zip!station/leak.bin" "$2/secret-hits.tsv"' _ "$GT_RC" "$GT/w/gates"
ok 'gates：报告、日志、输出里都没有私钥正文' bash -c '! grep -rqF -f <(grep -v -- "-----" "$1/keys/private.pem") "$1/w/gates" "$1/run3.out"' _ "$GT"
rm -f "$GT/w/channel/upload/files/dl/channels/test/blobs/sha256/leak.zip"
printf 'FAIL knob\n' >> "$GT/w/knob-audit/report.txt"
gates_run > "$GT/run4.out" 2>&1
GT_RC=$?
ok 'gates：knob-audit 报告有 FAIL → 门 3 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 3" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
sed -i '/^FAIL knob$/d' "$GT/w/knob-audit/report.txt"
STUB_VM_RC=1 gates_run > "$GT/run5.out" 2>&1
GT_RC=$?
ok 'gates：vm-check 不过 → 门 5 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 5" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json" "$GT/manifest.good"
jq -c '.payload = (.payload | @base64d | fromjson | .version = "9.9.9" | tojson | @base64)' "$GT/manifest.good" > "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json"
gates_run > "$GT/run6.out" 2>&1
GT_RC=$?
ok 'gates：信封被改 → 门 2 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 2" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/manifest.good" "$GT/w/channel/upload/files/dl/channels/test/bundle/amd64/manifest.json"
cp "$T/test-public.pem" "$GTM/dl/keys/test.pem"
gates_run > "$GT/run7.out" 2>&1
GT_RC=$?
ok 'gates：镜像目录的线上公钥不是本次的 → 门 2 失败' bash -c '[[ $1 != 0 ]] && grep -q "^FAIL  门 2" "$2"' _ "$GT_RC" "$GT/w/gates/report.txt"
cp "$GT/keys/public.pem" "$GTM/dl/keys/test.pem"
# A rehearsal: no live key in the mirror (pf-channel serves none for test), the run's own key as the anchor, no VM.
mv "$GTM/dl/keys/test.pem" "$GT/test.pem.kept"
install -d -m 0700 "$GT/w/rehearsal-key" && cp "$GT/keys/private.pem" "$GT/keys/public.pem" "$GT/w/rehearsal-key/"
STUB_VM_RC=1 REHEARSAL=1 gates_run > "$GT/run8.out" 2>&1
GT_RC=$?
ok 'gates（演练）：镜像目录没有 test 公钥，锚点是本次的一次性公钥 → 门 2 PASS；不连 VM → 门 5 SKIP' bash -c '
  [[ $1 == 0 ]] && grep -q "^PASS  门 2" "$2" && grep -q "^SKIP  门 5" "$2" ||
  { echo "gates 退出码 $1；run8.out 末尾："; tail -n 40 "$3"; exit 1; }' _ "$GT_RC" "$GT/w/gates/report.txt" "$GT/run8.out"
rm -r "$GT/w/rehearsal-key"
mv "$GT/test.pem.kept" "$GTM/dl/keys/test.pem"
# trust-chain.py on synthetic images: channel.json, base.json, labels, a seed
tc_image() {   # tc_image OUT KEYPEM [seed]: a docker-save-like tar.zst whose layer has the bootstrap files (+ a seed dir)
  python3 -I - "$@" <<'PY'
import io, json, sys, tarfile, subprocess, base64, hashlib
out, pem = sys.argv[1], open(sys.argv[2]).read()
spki = base64.b64decode("".join(l for l in pem.splitlines() if not l.startswith("-----")))
kid = "test-" + hashlib.sha256(spki).hexdigest()[:16]
def add(t, name, data):
    ti = tarfile.TarInfo(name); ti.size = len(data); t.addfile(ti, io.BytesIO(data))
layer = io.BytesIO()
with tarfile.open(fileobj=layer, mode="w") as l:
    add(l, "opt/polyforge/bootstrap/channel.json", json.dumps({"channel": "test", "origins": ["https://dl.example.org"], "root": "/channels/test", "keyId": kid, "publicKeyPem": pem}).encode())
    add(l, "opt/polyforge/bootstrap/base.json", json.dumps({"level": 2, "version": "0.0.1-dev.1", "stage0": 2}).encode())
    if len(sys.argv) > 3:
        add(l, "opt/polyforge/bootstrap/seed/manifest.json", b"{}")
img = io.BytesIO()
with tarfile.open(fileobj=img, mode="w") as t:
    add(t, "blobs/sha256/layer", layer.getvalue())
    add(t, "blobs/sha256/config", json.dumps({"config": {"Labels": {"ai.silgrid.polyforge.stage0": "2"}, "Env": []}}).encode())
subprocess.run(["zstd", "-q", "-o", out], input=img.getvalue(), check=True)
PY
}
TCK=$(key_id "$GT/keys/public.pem" test)
tc_image "$GT/good.tar.zst" "$GT/keys/public.pem"
ok 'trust-chain.py：channel.json 用本次公钥、base.json stage0 2、标签 stage0 2、无 seed → 0' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --linux-image "$GT/good.tar.zst"
tc_image "$GT/seed.tar.zst" "$GT/keys/public.pem" seed
no 'trust-chain.py：镜像里有 seed → 门 6 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --linux-image "$GT/seed.tar.zst"
tc_image "$GT/other.tar.zst" "$T/test-public.pem"
no 'trust-chain.py：channel.json 是另一把公钥 → 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --linux-image "$GT/other.tar.zst"
no 'trust-chain.py：版本不是本次 → 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.2 --stage0 2 --linux-image "$GT/good.tar.zst"
ok 'trust-chain.py：Mac 的主机镜像是频道的 base/arm64 文件（--mac-image，MACSPLIT）→ 0' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --mac-image "$GT/good.tar.zst"
no 'trust-chain.py：--mac-image 里有 seed → 门 6 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --mac-image "$GT/seed.tar.zst"
tc_mac_zip() {   # tc_mac_zip OUT KEYPEM [with-base]: a Polyforge.app zip whose app.asar embeds the key and its id (+ kiri/base/)
  python3 -I - "$@" <<'PY2'
import base64, hashlib, sys, zipfile
out, pem = sys.argv[1], open(sys.argv[2]).read()
spki = base64.b64decode("".join(l for l in pem.splitlines() if not l.startswith("-----")))
kid = "test-" + hashlib.sha256(spki).hexdigest()[:16]
with zipfile.ZipFile(out, "w") as z:
    z.writestr("Polyforge.app/Contents/Resources/app.asar", f"const key = {pem!r}; const id = {kid!r};")
    z.writestr("Polyforge.app/Contents/Resources/kiri/start.mjs", "")
    if len(sys.argv) > 3:
        z.writestr("Polyforge.app/Contents/Resources/kiri/base/base.json", "{}")
PY2
}
tc_mac_zip "$GT/mac.zip" "$GT/keys/public.pem"
tc_mac_zip "$GT/mac-base.zip" "$GT/keys/public.pem" with-base
ok 'trust-chain.py：Mac 应用不带镜像，app.asar 只嵌本次公钥 → 0' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --mac-zip "$GT/mac.zip"
no 'trust-chain.py：Mac 应用里还有 kiri/base（MACSPLIT 后不该带镜像）→ 失败' \
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$GT/keys/public.pem" --key-id "$TCK" --channel test --version 0.0.1-dev.1 --stage0 2 --mac-zip "$GT/mac-base.zip"

# ---------------------------------------------------------------- RELFLOW C: keep-going and the pre-freeze checks
for s in migrate-e2e smoke-local ssh-e2e drill smoke-bundle android-smoke; do ok "keep-going：$s 是可以接着跑的检查步骤" keep_going_step "$s"; done
for s in preflight verify package bundle-check images mac knob-audit stage gates rehearse publish-vm handoff; do no "keep-going：$s 失败就停" keep_going_step "$s"; done
# dev-release.sh itself on a fake kit: the real dev-release.sh, common.sh, config.sh and verify-items.sh at tools/release of a git
# checkout of its own (FKR: a release ships its kit's checkout's HEAD), every step a stub whose exit code (FK/rc/<step>)
# or sleep (FK/sleep/<step>) the case sets (freeze also records HEAD as the frozen commit, verify prints VERIFY_ONLY);
# its own sessions, logs, state and lock.
FK=$T/fk
FKR=$FK/repo
FKK=$FKR/tools/release
mkdir -p "$FKK/lib/steps" "$FK/rc" "$FK/sleep" "$FKR/apps"
cp "$KIT/dev-release.sh" "$FKK/" && cp "$LIB/common.sh" "$LIB/config.sh" "$LIB/verify-items.sh" "$LIB/env-settings.sh" "$LIB/entry.sh" "$LIB/release-version.mjs" "$FKK/lib/"
mkdir -p "$FKR/packages/shared/src" && cp "$REPO/packages/shared/src/release-order.mjs" "$FKR/packages/shared/src/"
mkdir -p "$FKR/workflows/_shared/scripts" "$FKR/.polyforge" && cp "$REPO/workflows/_shared/scripts/env-fingerprint" "$FKR/workflows/_shared/scripts/"
echo 'env_umask=022' > "$FKR/.polyforge/verify-scope.conf"
sed -i 's/^step_limits() {$/step_limits() {\n  [[ -z ${FK_LIMITS:-} || $1 != "${FK_LIMITS%% *}" ]] || { echo "${FK_LIMITS#* }"; return 0; }/' "$FKK/lib/common.sh"
for s in $(plan_for bundle) handoff; do   # one stub per script
  read -r script _ <<< "$(step_script "$s")"
  printf '#!/usr/bin/env bash\nstep=%s\necho "stub $step keep=${SMOKE_KEEP_GOING:-unset} only=${VERIFY_ONLY:-} umask=$(umask)"\n[[ $step != freeze ]] || git -C %s rev-parse HEAD > "$W/source-commit.txt"\n[[ ! -f %s/sleep/$step ]] || sleep 30\nexit "$(cat %s/rc/$step 2> /dev/null || echo 0)"\n' \
    "${script%.sh}" "$FKR" "$FK" "$FK" > "$FKK/lib/steps/$script"
done
echo one > "$FKR/apps/x"
fk_git() { git -C "$FKR" -c user.name=t -c user.email=t@example.invalid "$@"; }
fk_git init -q && fk_git add -A && fk_git commit -qm one
fk_run() {   # fk_run NAME ARGS...: the fake kit's dev-release.sh bundle 0.3.0-dev.90; output FK/NAME.out, rc echoed
  env RELEASE_SESSIONS="$FK/s-$1" RELEASE_RAW="$FK/r-$1" RELEASE_STATE_DIR="$FK/state" RELEASE_RUN_LOCK="$FK/lock" RELEASE_WATCH_TICK=0.1 \
    RELEASE_WATCH_GRACE=1 bash "$FKK/dev-release.sh" bundle --version 0.3.0-dev.90 --channel dev "${@:2}" > "$FK/$1.out" 2>&1
  echo $?
}
echo 1 > "$FK/rc/migrate-e2e"; echo 1 > "$FK/rc/smoke-bundle"   # two adjacent checks of the bundle plan
FK_RC=$(fk_run stop)
ok 'dev-release.sh（假 kit）：没有 --keep-going 时第一个失败的检查就停' bash -c '[[ $1 == 1 ]] && grep -q "stub migrate-e2e" "$2"/r-stop/*/steps/*-migrate-e2e.log &&
  ! ls "$2"/r-stop/*/steps/*-smoke-bundle.log > /dev/null 2>&1' _ "$FK_RC" "$FK"
FK_RC=$(fk_run kg --keep-going)
ok 'dev-release.sh --keep-going：失败的检查记下，接着跑后面相连的检查，到 knob-audit 前停，一次列出全部失败' bash -c '
  [[ $1 == 1 ]] && grep -q "migrate-e2e" "$2/kg.out" && grep -q "smoke-bundle" "$2/kg.out" && grep -q "keep-going" "$2/kg.out" &&
  ls "$2"/r-kg/*/steps/*-smoke-bundle.log > /dev/null && ! ls "$2"/r-kg/*/steps/*-knob-audit.log > /dev/null 2>&1 &&
  grep -q -- "--resume migrate-e2e" "$2/kg.out" && [[ $(grep -cE "^(migrate-e2e|smoke-bundle)[[:space:]]" "$2"/s-kg/*/steps.tsv) == 2 ]]' _ "$FK_RC" "$FK"
ok 'dev-release.sh --keep-going：步骤拿到 SMOKE_KEEP_GOING=1（没有该参数时为 0）' bash -c '
  grep -q "keep=1" "$1"/r-kg/*/steps/*-migrate-e2e.log && grep -q "keep=0" "$1"/r-stop/*/steps/*-migrate-e2e.log' _ "$FK"
rm -f "$FK/rc/"*
touch "$FK/sleep/smoke-bundle"
FK_RC=$(FK_LIMITS='smoke-bundle 30 1' fk_run wd)
ok 'dev-release.sh（假 kit）：卡住的步骤被看门狗停下（125），打印原因与续跑命令' bash -c '
  [[ $1 == 125 ]] && grep -q "看门狗：停滞" "$2/wd.out" && grep -q -- "--resume smoke-bundle" "$2/wd.out" &&
  grep -q "^smoke-bundle	125	" "$2"/s-wd/*/steps.tsv' _ "$FK_RC" "$FK"
rm -f "$FK/sleep/"*
FK_RC=$(fk_run ok)
ok 'dev-release.sh（假 kit）：全部 0 → 0' test "$FK_RC" = 0
FK_RC=$(umask 077; fk_run um)
ok 'dev-release.sh（假 kit）：调用者 umask 077 → 每个步骤 umask 0022，W 与 L 仍是 0700' bash -c '
  [[ $1 == 0 ]] && ! grep -L "umask=0022" "$2"/r-um/*/steps/*.log | grep -q . && [[ $(grep -l "umask=0022" "$2"/r-um/*/steps/*.log | wc -l) -gt 5 ]] &&
  [[ $(stat -c %a "$2"/s-um/*/) == 700 && $(stat -c %a "$2"/r-um/*/) == 700 ]]' _ "$FK_RC" "$FK"
# RELFLOW2: --commit, --resume verify --only, a resume after HEAD moved.
FK_C1=$(git -C "$FKR" rev-parse HEAD)
eq 'dev-release.sh（假 kit）：冻结的提交 = kit 所在 checkout 的 HEAD' "$FK_C1" bash -c 'cat "$1"/s-ok/*/source-commit.txt' _ "$FK"
FK_RC=$(fk_run cm --commit "${FK_C1:0:12}")
ok 'dev-release.sh --commit（HEAD 的短 sha）→ 跑通，运行上下文记完整 sha' bash -c '[[ $1 == 0 ]] && grep -qx "WANT_COMMIT=$3" "$2"/s-cm/*/release.env' _ "$FK_RC" "$FK" "$FK_C1"
echo two > "$FKR/apps/x" && fk_git commit -qam two
FK_RC=$(fk_run cm2 --commit "$FK_C1")
ok 'dev-release.sh --commit 不是 HEAD → 拒绝，什么都不建' bash -c '[[ $1 != 0 ]] && grep -q "但 HEAD 是" "$2/cm2.out" && [[ ! -e $2/s-cm2 ]]' _ "$FK_RC" "$FK"
FK_RC=$(fk_run cm3 --commit no-such-ref)
ok 'dev-release.sh --commit 找不到 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "没有提交 no-such-ref" "$2/cm3.out"' _ "$FK_RC" "$FK"
FK_RC=$(fk_run only1 --only test-browser)
ok 'dev-release.sh --only 不带 --resume verify → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "只与 --resume verify 一起用" "$2/only1.out"' _ "$FK_RC" "$FK"
echo 1 > "$FK/rc/verify"
FK_RC=$(fk_run vr)
ok 'dev-release.sh（假 kit）：verify 失败 → 停在 verify' bash -c '[[ $1 == 1 ]] && grep -q "^verify	1	" "$2"/s-vr/*/steps.tsv' _ "$FK_RC" "$FK"
FK_RC=$(fk_run vr --resume verify --only nope)
ok 'dev-release.sh --resume verify --only 未知子项 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "未知的 verify 子项 nope" "$2/vr.out"' _ "$FK_RC" "$FK"
rm -f "$FK/rc/verify"
FK_RC=$(fk_run vr --resume verify --only test-browser,build-web)
ok 'dev-release.sh --resume verify --only a,b：verify 拿到 VERIFY_ONLY，之后照常跑完' bash -c '
  [[ $1 == 0 ]] && grep -q "stub verify keep=0 only=test-browser,build-web" "$2"/r-vr/*/steps/*-verify.log &&
  grep -q "stub package keep=0 only=test-browser,build-web" "$2"/r-vr/*/steps/*-package.log' _ "$FK_RC" "$FK"
echo three > "$FKR/apps/x" && fk_git commit -qam three
FK_RC=$(fk_run vr --resume package)
ok '续跑：HEAD 已离开冻结的提交且改了 tools/release/ 以外 → 拒绝，提示从 freeze 重跑' bash -c '
  [[ $1 != 0 ]] && grep -q "tools/release/ 以外" "$2/vr.out" && grep -q -- "--resume freeze" "$2/vr.out"' _ "$FK_RC" "$FK"
FK_RC=$(fk_run vr --resume freeze)
ok '续跑：从 freeze 重跑 → 冻结新的 HEAD' bash -c '[[ $1 == 0 && $(cat "$2"/s-vr/*/source-commit.txt) == "$(git -C "$2/repo" rev-parse HEAD)" ]]' _ "$FK_RC" "$FK"
echo '# kit fix' >> "$FKK/dev-release.sh" && fk_git commit -qam 'kit fix'
FK_RC=$(fk_run vr --resume package)
ok '续跑：HEAD 与冻结的提交只差 tools/release/** → 允许，说明快照仍是冻结的提交' bash -c '
  [[ $1 == 0 ]] && grep -q "差异只在 tools/release/\*\*" "$2/vr.out"' _ "$FK_RC" "$FK"
echo dirty > "$FKR/apps/untracked"
FK_RC=$(fk_run vr --resume package)
ok '续跑：发布 worktree 不干净 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "工作树不干净" "$2/vr.out"' _ "$FK_RC" "$FK"
rm -f "$FKR/apps/untracked"
# ---------------------------------------------------------------- the rehearsal: dev-release.sh full --rehearsal, .polyforge/rehearse.sh
ok 'rehearsal_plan full：full 的计划到 rehearse 为止（不发 VM、不修剪、不 handoff），再 docker-restore、secret-scan' bash -c '
  . "$1"; r=$(rehearsal_plan full) f=$(plan_for full); [[ $r == "${f%% publish-vm *} docker-restore secret-scan" ]] &&
  [[ " $r " != *" publish-vm "* && " $r " != *" prune-vm "* && " $r " != *" handoff "* ]]' _ "$LIB/common.sh"
eq 'rehearsal_version：rc.1 之后演练 rc.2' 0.3.0-rc.2 rehearsal_version 0.3.0-rc.1
eq 'rehearsal_version：dev.31 之后演练 dev.32' 0.3.0-dev.32 rehearsal_version 0.3.0-dev.31
eq 'rehearsal_version：RC 开发号之后演练下一个开发号' 0.3.0-rc.4.dev.3 rehearsal_version 0.3.0-rc.4.dev.2
no 'rehearsal_version：正式版之后没有本线的下一个号' rehearsal_version 0.3.0
no 'rehearsal_version：没有上一次发布 → 失败' rehearsal_version ''
eq 'dist_key_id：dev 是钉住的 DEV_KEY_ID' "$DEV_KEY_ID" bash -c '. "$1"; DIST_KEY_NAME=dev; dist_key_id' _ "$LIB/common.sh"
eq 'dist_key_id：test 是一次性公钥自己的 key id' "$(key_id "$T/test-public.pem" test)" \
  bash -c '. "$1"; DIST_KEY_NAME=test DIST_PUBKEY=$2; dist_key_id' _ "$LIB/common.sh" "$T/test-public.pem"
ok 'rehearsal_context：test 频道、W 里的一次性密钥，发布状态与制品读 W 里的副本' bash -c '
  W=/w/run REHEARSAL=1; . "$1"; [[ $DIST_CHANNEL == test && $DIST_KEY_NAME == test && $DIST_KEY == /w/run/rehearsal-key/private.pem &&
    $DIST_PUBKEY == /w/run/rehearsal-key/public.pem && $STATE_DIR == /w/run/state && $ARTIFACTS == /w/run/artifacts ]]' _ "$LIB/common.sh"
RH_DRY=$(RELEASE_STATE_DIR=$T/state-empty RELEASE_SESSIONS=$T/s RELEASE_RAW=$T/r bash "$KIT/dev-release.sh" full --rehearsal --version 0.3.0-rc.2 --dry-run 2>&1)
ok 'dev-release.sh full --rehearsal（dry-run）：test 频道、前缀 pf286-rh-rc2-，签名读运行目录里的一次性密钥，从不读发布私钥' bash -c '
  [[ $1 == *"Polyforge 发布演练"* && $1 == *"Docker 前缀 pf286-rh-rc2-"* && $1 == *"-286-rh-rc2-"* && $1 == *"rehearsal-key/private.pem"* ]] &&
  [[ $1 != *"$2"* && $1 != *"该步的计划打印失败"* ]]' _ "$RH_DRY" "$T/no-signing-key.pem"
ok 'dev-release.sh full --rehearsal（dry-run）：停在 rehearse，再 docker-restore、secret-scan；不问 VM（preflight、门 5）' bash -c '
  [[ $1 == *"] rehearse —"* && $1 == *"] docker-restore —"* && $1 == *"] secret-scan —"* ]] &&
  [[ $1 != *"] publish-vm —"* && $1 != *"] prune-vm —"* && $1 != *"] handoff —"* && $1 != *pub_ssh* && $1 != *vm-check.sh* ]] &&
  [[ $1 == *"演练：不连 VM、不查线上证书"* && $1 == *"门 5 VM 暴露面：演练不连 VM"* ]]' _ "$RH_DRY"
ok 'dev-release.sh full --rehearsal（dry-run）：主机镜像与门禁用一次性 key id，Mac 应用照旧核对 dev 公钥' bash -c '
  [[ $1 == *"PF_CHANNEL_KEY_ID=test-"* && $1 == *"--host --key-id test-"* ]] &&
  [[ $1 == *"trust-chain.py --pubkey $2 --key-id $3 --channel dev"*"--mac-zip"* ]]' _ "$RH_DRY" "$PUBKEY" "$DEV_KEY_ID"
ok 'dev-release.sh full --channel dev（dry-run）：发布不带演练的东西（没有 PF_CHANNEL_KEY_ID、门 5 照跑、签名读发布私钥）' bash -c '
  out=$(RELEASE_STATE_DIR=$2/state-empty RELEASE_SESSIONS=$2/s RELEASE_RAW=$2/r bash "$1/dev-release.sh" full --version 0.3.0-rc.2 --channel dev --dry-run 2>&1)
  [[ $out != *PF_CHANNEL_KEY_ID* && $out != *rehearsal-key* && $out == *"vm-check.sh"* && $out == *"< $3 "* && $out == *"] publish-vm —"* ]]' \
  _ "$KIT" "$T" "$T/no-signing-key.pem"
for bad in 'bundle --rehearsal --version 0.3.0-rc.2' 'full --rehearsal --version 0.3.0-rc.2 --channel dev' \
  'full --rehearsal --version 0.3.0-rc.2 --resume verify' 'full --rehearsal --version 0.3.0-rc.2 --until publish-vm'; do
  # shellcheck disable=SC2086  # the arguments are words
  no "dev-release.sh $bad → 拒绝" env RELEASE_STATE_DIR="$T/state-empty" RELEASE_SESSIONS="$T/s" RELEASE_RAW="$T/r" bash "$KIT/dev-release.sh" $bad --dry-run
done
# The real dev-release.sh and common.sh on a fake kit whose every step of the full plan is a stub (as FK above): what a
# rehearsal run makes, hands its steps and leaves behind.
RK=$T/rk
RKR=$RK/repo
RKK=$RKR/tools/release
mkdir -p "$RKK/lib/steps" "$RK/rc" "$RK/state" "$RK/artifacts/base" "$RKR/apps" "$RKR/.polyforge"
cp "$KIT/dev-release.sh" "$RKK/" && cp "$LIB/common.sh" "$LIB/config.sh" "$LIB/verify-items.sh" "$LIB/entry.sh" "$LIB/release-version.mjs" "$RKK/lib/"
mkdir -p "$RKR/packages/shared/src" && cp "$REPO/packages/shared/src/release-order.mjs" "$RKR/packages/shared/src/"
cp "$KIT/../../.polyforge/rehearse.sh" "$RKR/.polyforge/"
printf 'LAST_VERSION=0.3.0-dev.89\n' > "$RK/state/last-release.env"
echo base > "$RK/artifacts/base/b"
for s in $(plan_for full) handoff; do
  read -r script _ <<< "$(step_script "$s")"
  cat > "$RKK/lib/steps/$script" <<STUB
#!/usr/bin/env bash
step=${script%.sh}
. "\$(dirname -- "\$0")/../common.sh"
echo "stub \$step rehearsal=\$REHEARSAL ch=\$DIST_CHANNEL key=\$DIST_KEY mode=\$(stat -c %a "\$DIST_KEY" 2> /dev/null) state=\$STATE_DIR art=\$ARTIFACTS"
[[ \$step != baseline ]] || : > "\$W/baseline-containers.txt"
[[ \$step != freeze ]] || git -C "\$REPO" rev-parse HEAD > "\$W/source-commit.txt"
if [[ \$step == verify ]]; then
  mkdir -p "\$L/verify"
  printf 'test-unit\t%s\ta\tb\t%s\trun\n' "\$(cat "$RK/rc/verify-unit" 2> /dev/null || echo 0)" "\$L/verify/test-unit.log" > "\$L/verify/exit-codes.tsv"
fi
exit "\$(cat "$RK/rc/\$step" 2> /dev/null || echo 0)"
STUB
done
rk_git() { git -C "$RKR" -c user.name=t -c user.email=t@example.invalid "$@"; }
echo one > "$RKR/apps/x"
rk_git init -q && rk_git add -A && rk_git commit -qm one
rk_env=(env RELEASE_STATE_DIR="$RK/state" RELEASE_ARTIFACTS="$RK/artifacts" RELEASE_RUN_LOCK="$RK/lock" RELEASE_WATCH_TICK=0.1
  RELEASE_WATCH_GRACE=1)
rk_run() {   # rk_run NAME ARGS...: the fake kit's dev-release.sh full --rehearsal 0.3.0-dev.90; output RK/NAME.out, rc echoed
  "${rk_env[@]}" RELEASE_SESSIONS="$RK/s-$1" RELEASE_RAW="$RK/r-$1" bash "$RKK/dev-release.sh" full --rehearsal --version 0.3.0-dev.90 \
    "${@:2}" > "$RK/$1.out" 2>&1
  echo $?
}
RK_RC=$(rk_run ok)
ok 'dev-release.sh --rehearsal（假 kit）：全部 0 → 0，steps.tsv 正是演练计划，没有 handoff' bash -c '
  [[ $1 == 0 ]] && [[ $(awk -F "\t" "!/^#/ { print \$1 }" "$2"/s-ok/*/steps.tsv | paste -sd " ") == "$3" ]] && ! ls "$2"/r-ok/*/steps/*handoff* > /dev/null 2>&1 &&
  grep -q "演练完成" "$2/ok.out"' _ "$RK_RC" "$RK" "$(rehearsal_plan full)"
ok 'dev-release.sh --rehearsal（假 kit）：运行目录 <UTC>-286-rh-dev90-<hex>，发布的 --resume 找不到它' bash -c '
  . "$1"; d=$(find_run "$2/s-ok" rh-dev90) && [[ $d == *-286-rh-dev90-???? ]] && [[ -z $(find_run "$2/s-ok" dev90) ]]' _ "$LIB/common.sh" "$RK"
ok 'dev-release.sh --rehearsal（假 kit）：步骤拿到 REHEARSAL=1、test 频道、W 里 0600 的一次性私钥、发布状态与制品的副本' bash -c '
  w=$(ls -d "$1"/s-ok/*/); w=${w%/}; grep -q "stub package rehearsal=1 ch=test key=$w/rehearsal-key/private.pem mode=600 state=$w/state art=$w/artifacts" "$1"/r-ok/*/steps/*-package.log' _ "$RK"
ok 'dev-release.sh --rehearsal（假 kit）：结束后一次性私钥已删；发布状态与制品是硬链接副本（原件不动）' bash -c '
  w=$(ls -d "$1"/s-ok/*/); [[ ! -e $w/rehearsal-key ]] && [[ $(stat -c %i "$w/artifacts/base/b") == $(stat -c %i "$1/artifacts/base/b") ]] &&
  cmp -s "$w/state/last-release.env" "$1/state/last-release.env" && [[ $(stat -c %a "$w/state") == 700 ]]' _ "$RK"
echo 1 > "$RK/rc/smoke-local"
RK_RC=$(rk_run red --keep-going)
ok 'dev-release.sh --rehearsal（假 kit）：检查失败 → 停下，不提示续跑；收尾照样跑 docker-restore、删私钥' bash -c '
  w=$(ls -d "$2"/s-red/*/); [[ $1 == 1 ]] && grep -q "演练不续跑" "$2/red.out" && ! grep -q -- "--resume" "$2/red.out" &&
  grep -q "stub docker-restore rehearsal=1" "$2"/r-red/*/steps/rehearsal-restore.log && [[ ! -e $w/rehearsal-key ]] &&
  ! grep -q "^handoff" "$w/steps.tsv"' _ "$RK_RC" "$RK"
rm -f "$RK/rc/"*
RK_RC=$(rk_run until --until verify)
ok 'dev-release.sh --rehearsal --until verify（假 kit）：停在 verify，收尾跑 docker-restore' bash -c '
  [[ $1 == 0 ]] && ! grep -q "^pf	" "$2"/s-until/*/steps.tsv && grep -q "stub docker-restore" "$2"/r-until/*/steps/rehearsal-restore.log' _ "$RK_RC" "$RK"
exec 8> "$RK/lock"
flock 8
RK_RC=$(RELEASE_RUN_LOCK_WAIT=1 rk_run lock)
ok 'dev-release.sh：RELEASE_RUN_LOCK_WAIT 秒内等不到发布锁 → 拒绝，什么都不建' bash -c '[[ $1 != 0 ]] && grep -q "秒内没有结束" "$2/lock.out" && [[ ! -e $2/s-lock ]]' _ "$RK_RC" "$RK"
exec 8>&-
RK_RC=$(RELEASE_RUN_LOCK_WAIT=x rk_run lockx)
ok 'dev-release.sh：RELEASE_RUN_LOCK_WAIT 不是秒数 → 拒绝' bash -c '[[ $1 != 0 ]] && grep -q "要是秒数" "$2/lockx.out"' _ "$RK_RC" "$RK"
# .polyforge/rehearse.sh on the fake repo: its worktree, the fragments a release assembles, the result and exit code.
mkdir -p "$RK/bin" "$RK/work"
printf '#!/bin/sh\n[ "$*" = "run ./tools/fragments assemble" ] || exit 2\ncat docs/upgrade.d/*.md >> docs/upgrade.md && rm -r docs/upgrade.d\n' > "$RK/bin/go"
chmod +x "$RK/bin/go"
rk_reh() {   # rk_reh NAME ARGS...: the fake repo's .polyforge/rehearse.sh; result RK/NAME.json, stdout+stderr RK/NAME.log, rc echoed
  "${rk_env[@]}" PATH="$RK/bin:$PATH" PF_REHEARSAL_WORK="$RK/work" RELEASE_SESSIONS="$RK/rs" RELEASE_RAW="$RK/rr" \
    bash "$RKR/.polyforge/rehearse.sh" --out "$RK/$1.json" "${@:2}" > "$RK/$1.log" 2>&1
  echo $?
}
RK_C1=$(git -C "$RKR" rev-parse HEAD)
RK_RC=$(rk_reh green)
ok 'rehearse.sh：全部通过 → 0，结果 green、记下提交与版本、每项 pass，临时 worktree 已删' bash -c '
  [[ $1 == 0 ]] && jq -e --arg c "$3" ".status == \"green\" and .commit == \$c and .assembled_commit == \$c and .version == \"0.3.0-dev.90\"
    and ([.checks[] | select(.status != \"pass\")] | length == 0) and ([.checks[].name] | index(\"rehearse\") != null)
    and ([.checks[].name] | index(\"verify:test-unit\") != null)" "$2/green.json" > /dev/null &&
  [[ $(git -C "$2/repo" worktree list | wc -l) == 1 && -z $(ls -A "$2/work") ]]' _ "$RK_RC" "$RK" "$RK_C1"
ok 'rehearse.sh：先删掉早先被杀的演练留下的本版本主机镜像标签（286-rh-<tag>）' bash -c '
  grep -qx "docker image rm polyforge-workstation-kiri:286-rh-dev90-arm64" "$1" && grep -qx "docker image rm polyforge-workstation-kiri:286-rh-dev90-amd64" "$1"' _ "$T/docker-calls"
ok 'rehearse.sh：运行目录只留步骤表、运行上下文、冻结的提交（构建产物删掉），日志留着' bash -c '
  w=$(jq -r .run_dir "$1/green.json"); [[ $(ls "$w" | paste -sd " ") == "release.env source-commit.txt steps.tsv" ]] &&
  [[ -f $(jq -r .log_dir "$1/green.json")/rehearse-kit.out ]]' _ "$RK"
mkdir -p "$RKR/docs/upgrade.d" && echo head > "$RKR/docs/upgrade.md" && echo frag > "$RKR/docs/upgrade.d/1.md"
printf 'doc=docs/upgrade.md docs/upgrade.d\n' > "$RKR/.polyforge/fragments.conf"
rk_git add -A && rk_git commit -qm fragments
RK_C2=$(git -C "$RKR" rev-parse HEAD)
RK_RC=$(rk_reh frag)
ok 'rehearse.sh：有等待拼接的片段 → 在 worktree 里拼接并提交（不推送），冻结的是拼接后的提交' bash -c '
  [[ $1 == 0 ]] && a=$(jq -r .assembled_commit "$2/frag.json") && [[ $(jq -r .commit "$2/frag.json") == "$3" && $a != "$3" ]] &&
  [[ $(cat "$(jq -r .run_dir "$2/frag.json")/source-commit.txt") == "$a" ]] && [[ $(git -C "$2/repo" rev-parse HEAD) == "$3" ]]' _ "$RK_RC" "$RK" "$RK_C2"
echo 1 > "$RK/rc/smoke-local"
RK_RC=$(rk_reh red)
ok 'rehearse.sh：一项检查失败 → 1，结果 red，列出失败的检查' bash -c '
  [[ $1 == 1 ]] && jq -e ".status == \"red\" and ([.checks[] | select(.status == \"fail\") | .name] == [\"smoke-local\"])" "$2/red.json" > /dev/null' _ "$RK_RC" "$RK"
echo 1 > "$RK/rc/verify"; echo 1 > "$RK/rc/verify-unit"
RK_RC=$(rk_reh vred)
ok 'rehearse.sh：verify 的子项失败 → red，结果里有 verify:<子项>' bash -c '
  [[ $1 == 1 ]] && jq -e "[.checks[] | select(.status == \"fail\") | .name] == [\"verify\", \"verify:test-unit\"]" "$2/vred.json" > /dev/null' _ "$RK_RC" "$RK"
rm -f "$RK/rc/verify" "$RK/rc/verify-unit"
RK_RC=$(rk_reh rerun --rerun verify)
ok 'rehearse.sh --rerun verify：跑到 verify 为止，只报 verify（后面失败的 smoke-local 没跑到）→ green' bash -c '
  [[ $1 == 0 ]] && jq -e "[.checks[].name] == [\"verify\"] and .status == \"green\"" "$2/rerun.json" > /dev/null' _ "$RK_RC" "$RK"
RK_RC=$(rk_reh rerunbad --rerun publish-vm)
ok 'rehearse.sh --rerun 演练计划以外的检查 → 2' test "$RK_RC" = 2
rm -f "$RK/rc/"*
echo 1 > "$RK/rc/preflight"
RK_RC=$(rk_reh env)
ok 'rehearse.sh：preflight 失败（环境）→ 2，结果 error' bash -c '[[ $1 == 2 ]] && jq -e ".status == \"error\"" "$2/env.json" > /dev/null' _ "$RK_RC" "$RK"
rm -f "$RK/rc/"*
RK_RC=$(rk_reh nocommit --commit no-such-ref)
ok 'rehearse.sh：提交不存在 → 2，结果 error 并写明原因' bash -c '[[ $1 == 2 ]] && jq -e ".status == \"error\" and (.reason | test(\"no-such-ref\"))" "$2/nocommit.json" > /dev/null' _ "$RK_RC" "$RK"
# unmatched_release_paths ROOT: the release_paths globs of ROOT's rehearsal.json no tracked file matches. A glob inside a
# fragment directory .polyforge/fragments.conf declares (doc=<file> <dir>) is exempt: a release assembles the fragments
# into their file and empties the directory, and the glob must hold on both sides of that.
unmatched_release_paths() {
  local root=$1 g dirs=() line rest
  while IFS= read -r line; do
    [[ $line == doc=* ]] || continue
    read -r _ rest <<< "${line#doc=}"
    [[ -n $rest ]] && dirs+=("${rest%/}/")
  done < <(cat "$root/.polyforge/fragments.conf" 2> /dev/null)
  while IFS= read -r g; do
    [[ -n $(git -C "$root" ls-files -- ":(glob)$g") ]] && continue
    local exempt=0 d
    for d in "${dirs[@]}"; do [[ $g == "$d"* ]] && exempt=1; done
    (( exempt )) || echo "$g"
  done < <(jq -r ".release_paths[]" "$root/.polyforge/rehearsal.json")
}
RP=$T/release-paths
mkdir -p "$RP/.polyforge" "$RP/tools" && git -C "$RP" init -q && echo x > "$RP/tools/a.sh"
printf 'doc=docs/upgrade.md docs/upgrade.d\n' > "$RP/.polyforge/fragments.conf"
printf '{"release_paths": ["tools/**", "docs/upgrade.d/**", "gone/**"]}\n' > "$RP/.polyforge/rehearsal.json"
git -C "$RP" add -A
eq 'release_paths：片段目录拼接后为空也不算没匹配（fragments.conf 声明的目录），别的空 glob 照报' 'gone/**' unmatched_release_paths "$RP"
rehearsal_json_ok() {   # rehearsal_json_ok ROOT: ROOT's rehearsal.json names the procedure, the kit and real paths
  local f=$1/.polyforge/rehearsal.json left
  jq -e '.contract == 1 and .run.command == ["bash", ".polyforge/rehearse.sh"] and .rerun.command[1] == ".polyforge/rehearse.sh"
    and (.release_paths | index("tools/release/**") != null and index(".polyforge/rehearse.sh") != null)
    and (.daily_after | test("^[0-2][0-9]:[0-5][0-9]$"))' "$f" > /dev/null || return 1
  left=$(unmatched_release_paths "$1")
  [[ -z $left ]] || { echo "没有文件匹配：$left"; return 1; }
}
ok '.polyforge/rehearsal.json：契约 1，命令是 rehearse.sh，每条 release_paths 都匹配到仓库里的文件（片段目录除外），发布工具与 rehearse.sh 在内' rehearsal_json_ok "$KIT/../.."
# The smokes' own keep-going: lib/smoke/keepgoing.mjs (ui-check)
ok 'keepgoing.mjs：SMOKE_KEEP_GOING=1 时失败的段记下，后面的段照跑，最后一次报全部' node --input-type=module -e '
  const { checklist } = await import(process.argv[1]);
  const ran = [];
  const c = checklist({ keepGoing: true, log: () => {} });
  await c.section("a", async () => ran.push("a"));
  await c.section("b", async () => { ran.push("b"); throw new Error("stale literal"); });
  await c.section("c", async () => ran.push("c"));
  if (ran.join() !== "a,b,c") process.exit(1);
  try { c.finish(); process.exit(1); } catch (e) { if (!/1 段检查失败：b/.test(e.message)) process.exit(1); }' "$LIB/smoke/keepgoing.mjs"
ok 'keepgoing.mjs：默认（不 keep-going）第一处失败就抛，后面的段不跑；必需段总是抛' node --input-type=module -e '
  const { checklist } = await import(process.argv[1]);
  const ran = [];
  const c = checklist({ keepGoing: false, log: () => {} });
  try { await c.section("b", async () => { throw new Error("x"); }); process.exit(1); } catch {}
  const k = checklist({ keepGoing: true, log: () => {} });
  try { await k.section("login", async () => { throw new Error("y"); }, { required: true }); process.exit(1); } catch {}
  k.finish();' "$LIB/smoke/keepgoing.mjs"
ok 'ui-check.mjs：语法正确，每段检查都经 section()，登录是必需段，最后 finish()' bash -c '
  node --check "$1" && grep -q "checklist" "$1" && [[ $(grep -c "await section(" "$1") -ge 10 ]] && grep -q "required: true" "$1" && grep -q "finish()" "$1"' _ "$LIB/smoke/ui-check.mjs"
# verify-mac.py --static: the client build's checks alone (INTEG, before the freeze), every failure at once
VMS=$T/vms
mkdir -p "$VMS/out/main" "$VMS/out/preload" "$VMS/out/renderer"
python3 -I - "$LIB/smoke/verify-mac.py" "$VMS" <<'PY'
import ast, sys
# a client build with every marker client_build_checks looks for: the strings it tests `in main`, directly or in a loop
src, d = open(sys.argv[1], encoding="utf8").read(), sys.argv[2]
fn = next(n for n in ast.walk(ast.parse(src)) if isinstance(n, ast.FunctionDef) and n.name == "client_build_checks")
needles = set()
for node in ast.walk(fn):
    if isinstance(node, ast.Compare) and isinstance(node.ops[0], ast.In) and isinstance(node.comparators[0], ast.Name) and node.comparators[0].id == "main":
        if isinstance(node.left, ast.Constant):
            needles.add(node.left.value)
    if isinstance(node, ast.For) and isinstance(node.target, ast.Name) and node.target.id == "needle" and isinstance(node.iter, ast.Tuple):
        needles.update(e.value for e in node.iter.elts if isinstance(e, ast.Constant))
needles.update(["TRAFFIC_LIGHT_ROW_HEIGHT = 48;", "const BUTTON = { width: 16, height: 16, gap: 8 };",
                "TRAFFIC_LIGHT_POSITION = { x: 12, y: (TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON.height) / 2 }"])
open(f"{d}/out/main/index.js", "w").write("\n".join(sorted(needles)))
open(f"{d}/out/main/ssh-session-X.js", "w").write('require("cpu-features") sshcrypto.node ssh-ed25519')
open(f"{d}/out/preload/local-workstation.js", "w").write("onHostUpdateRequest upgradeImage")
open(f"{d}/package.json", "w").write('{"name": "polyforge-client", "version": "0.3.0"}')
PY
ok 'verify-mac.py --static：客户端构建带齐全部标记 → 0' python3 -I "$LIB/smoke/verify-mac.py" --static "$VMS/out" "$VMS/package.json"
sed -i 's/检查更新…//; $ a autoUpdater' "$VMS/out/main/index.js"
VMS_OUT=$(python3 -I "$LIB/smoke/verify-mac.py" --static "$VMS/out" "$VMS/package.json" 2>&1)
VMS_RC=$?
ok 'verify-mac.py --static：缺一个标记、多一个已删的标记 → 失败，两处一次列出' bash -c '[[ $1 != 0 && $2 == *"检查更新…"* && $2 == *autoUpdater* ]]' _ "$VMS_RC" "$VMS_OUT"
# dev.31 PREVIEW: a host's /preview/<port>/ in a BrowserWindow of its own (main/index.ts openPreview, the build's text
# here): the host page's session, no preload, every navigation, redirect and new window kept to that origin's /preview/;
# PORTS (polyforge#308 B3): where else it may go is previewExit's — the host's own page to its window (showHost), a new
# window for another site to the system browser at most once a second. verify-mac lets that one window be a
# BrowserWindow, locked so, and no other; and a subframe of a host page goes only to the 网页 tab's pages on the host's
# preview origin (another origin than the page, whose window holds the app's bridges).
VMP=$T/vmp
cp -a "$VMS" "$VMP"
# VMS's build with the marker the case above took out back in and the one it added gone: it passes as it is.
sed -i '/^autoUpdater$/d' "$VMP/out/main/index.js"
printf '检查更新…\n' >> "$VMP/out/main/index.js"
cat >> "$VMP/out/main/index.js" <<'JS'
const previewPath = (url) => /^\/preview\/[1-9][0-9]{0,4}\//.test(url.pathname) && Number(url.pathname.split("/")[2]) <= 65535 && !/%(?:2f|5c)/i.test(url.pathname);
const filesPath = (url) => /^\/files\/[^/]+\//.test(url.pathname) && !/%(?:2f|5c)/i.test(url.pathname);
function isPreviewPage(origin, address) {
  const url = URL.parse(address);
  return !!url && onHostName(origin, url) && (previewPath(url) || filesPath(url));
}
const isolatedPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  webSecurity: true,
  navigateOnDragDrop: false
};
function isExternalWebPage(origin, address) {
  const url = URL.parse(address);
  if (!url || url.username || url.password || url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.origin !== origin;
}
function previewExit(origin, address, how) {
  if (isPreviewPage(origin, address)) return "preview";
  if (allowsAppNavigation(origin, address)) return "host";
  return how === "window" && isExternalWebPage(origin, address) ? "browser" : "refuse";
}
function openPreview(origin, profile, url, showHost) {
  const window = new electron.BrowserWindow({
    width: 1200,
    height: 800,
    title: "端口",
    autoHideMenuBar: true,
    webPreferences: { ...isolatedPreferences, session: profile }
  });
  const contents = window.webContents;
  let handedOut = 0;
  const leave = (next, how) => {
    const where = previewExit(origin, next, how);
    if (where === "host") showHost();
    if (where === "browser" && Date.now() - handedOut >= 1e3) {
      handedOut = Date.now();
      void electron.shell.openExternal(next);
    }
    return where;
  };
  contents.setWindowOpenHandler(({ url: next }) => {
    if (leave(next, "window") === "preview") openPreview(origin, profile, next, showHost);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event) => {
    if (leave(event.url, "navigate") !== "preview") event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isPreviewPage(origin, event.url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  void window.loadURL(url);
}
    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);
JS
ok 'verify-mac.py --static：预览窗口（openPreview：主机页的会话、无 preload、只留在同源 /preview/）是唯一另一个 BrowserWindow → 0' \
  python3 -I "$LIB/smoke/verify-mac.py" --static "$VMP/out" "$VMS/package.json"
vmp_variant() {   # vmp_variant NAME SED: a copy of VMP's build with one edit; verify-mac --static's exit code and output
  rm -rf "$T/vmp-$1" && cp -a "$VMP" "$T/vmp-$1" && sed -i "$2" "$T/vmp-$1/out/main/index.js"
  python3 -I "$LIB/smoke/verify-mac.py" --static "$T/vmp-$1/out" "$VMS/package.json"
}
no 'verify-mac.py --static：预览窗口带 preload → 失败' vmp_variant preload 's|webPreferences: { ...isolatedPreferences, session: profile }|webPreferences: { ...isolatedPreferences, session: profile, preload: "/x.js" }|'
no 'verify-mac.py --static：预览窗口的导航不再限于同源 /preview/ → 失败' vmp_variant navigate 's|    if (leave(event.url, "navigate") !== "preview") event.preventDefault();|    leave(event.url, "navigate");|'
no 'verify-mac.py --static：页面自己跳到别的网站也交给系统浏览器 → 失败' vmp_variant navigate-out 's|  return how === "window" \&\& isExternalWebPage(origin, address)|  return isExternalWebPage(origin, address)|'
no 'verify-mac.py --static：交给系统浏览器不再限速 → 失败' vmp_variant unthrottled 's| \&\& Date.now() - handedOut >= 1e3||'
no 'verify-mac.py --static：isExternalWebPage 放行带账号密码的地址 → 失败' vmp_variant credentials 's/url.username || url.password || url.protocol/url.protocol/'
no 'verify-mac.py --static：主机页的子框架任意导航（开发页挨着应用桥）→ 失败' vmp_variant subframe 's#: isWebTabFrame(origin, event.url))) event.preventDefault();#: true)) event.preventDefault();#'
no 'verify-mac.py --static：主机页的子框架可以重定向到任意地址 → 失败' vmp_variant subframe-redirect 's#    if (event.isMainFrame ? allowsAppNavigation(origin, event.url) : isWebTabFrame(origin, event.url)) return;#    if (!event.isMainFrame || allowsAppNavigation(origin, event.url)) return;#'
no 'verify-mac.py --static：网页标签的框架可以是主机页自己的源（同源 iframe 碰得到应用桥）→ 失败' vmp_variant same-origin-frame 's#return !!url \&\& url.origin !== origin \&\& onHostName#return !!url \&\& onHostName#'
no 'verify-mac.py --static：onHostName 不再比主机名 → 失败' vmp_variant hostname 's#url.hostname === home.hostname \&\& ##'
no 'verify-mac.py --static：预览窗口放行任意新窗口 → 失败' vmp_variant open 's|    return { action: "deny" };|    return { action: "allow" };|'
no 'verify-mac.py --static：isPreviewPage 不再限于主机名 → 失败' vmp_variant origin 's/return !!url \&\& onHostName(origin, url) \&\& (previewPath(url) || filesPath(url));/return !!url \&\& (previewPath(url) || filesPath(url));/'
no 'verify-mac.py --static：/files/ 页面不再限于 /files/<工作空间>/ → 失败' vmp_variant files 's|^const filesPath = (url) => /^\\/files\\/\[^/\]+\\//.test(url.pathname)|const filesPath = (url) => /^\\//.test(url.pathname)|'
no 'verify-mac.py --static：主机页不经 isPreviewPage 就开预览 → 失败' vmp_variant caller 's|    if (isPreviewPage(origin, url)) openPreview(origin, contents.session, url, showHost);|    openPreview(origin, contents.session, url, showHost);|'
no 'verify-mac.py --static：openPreview 之外还有 BrowserWindow → 失败' vmp_variant other '$ a const extra = new electron.BrowserWindow({});'
no 'verify-mac.py --static：隔离选项不再 sandbox → 失败' vmp_variant sandbox 's|  sandbox: true,|  sandbox: false,|'
# verify-mac.py --kiri: the package's Resources/kiri alone (MACSPLIT: no host image in the app; start.mjs, the Kiri
# runtime and release.json with this release and the app's lowest base level, which the paired arm64 base meets)
VK=$T/vmk
mkdir -p "$VK/kiri"
cp "$APPS/workstation/kiri/start.mjs" "$VK/kiri/start.mjs"
printf 'kiri archive' > "$VK/kiri/K.tar.gz"
printf '{"version":"0","archive":"K.tar.gz","sha256":"%s"}\n' "$(sha256sum < "$VK/kiri/K.tar.gz" | cut -c1-64)" > "$VK/kiri/runtime.json"
VK_MIN=$(node --input-type=module -e 'process.stdout.write(String((await import(process.argv[1])).MIN_BASE_LEVEL))' "$APPS/client/src/main/kiri-pin.mjs")
printf '{"version":"0.3.0-dev.31","minBaseLevel":%s}\n' "$VK_MIN" > "$VK/kiri/release.json"
printf '{"version":"0.3.0-dev.31","level":%s,"imageId":"sha256:%s","stage0":2}\n' "$VK_MIN" "$(printf 'a%.0s' {1..64})" > "$VK/mac-base.json"
ok 'verify-mac.py --kiri：只有 start.mjs、Kiri 运行时与 release.json（本版本、最低 base level = kiri-pin.mjs），配对的 arm64 base 不低于它 → 0' \
  python3 -I "$LIB/smoke/verify-mac.py" --kiri "$VK/kiri" "$APPS" 0.3.0-dev.31 "$VK/mac-base.json"
no 'verify-mac.py --kiri：release.json 的版本不是本次 → 失败' python3 -I "$LIB/smoke/verify-mac.py" --kiri "$VK/kiri" "$APPS" 0.3.0-dev.32 "$VK/mac-base.json"
printf '{"version":"0.3.0-dev.31","level":%s}\n' "$((VK_MIN - 1))" > "$VK/low-base.json"
no 'verify-mac.py --kiri：配对的 arm64 base 低于应用要求的最低 base level → 失败' python3 -I "$LIB/smoke/verify-mac.py" --kiri "$VK/kiri" "$APPS" 0.3.0-dev.31 "$VK/low-base.json"
mkdir -p "$VK/kiri/base" && printf '{}' > "$VK/kiri/base/base.json"
VK_OUT=$(python3 -I "$LIB/smoke/verify-mac.py" --kiri "$VK/kiri" "$APPS" 0.3.0-dev.31 "$VK/mac-base.json" 2>&1)
VK_RC=$?
ok 'verify-mac.py --kiri：应用里还有 base/（主机镜像）→ 失败并说出来' bash -c '[[ $1 == 1 && $2 == *"FAIL"*"base"* ]]' _ "$VK_RC" "$VK_OUT"
# precheck.sh: R's release checks against V before the freeze (INTEG); here on a fake V
PV=$T/pv
mkdir -p "$PV/client/src/renderer" "$PV/client/out" "$PV/workstation" "$PV/site" "$PV/android" "$PV/ios"
cp -a "$VMS/out/." "$PV/client/out/" && cp "$VMS/package.json" "$PV/client/package.json"
sed -i '/^autoUpdater$/d; $ a 检查更新…' "$PV/client/out/main/index.js"
# A probe beside ui-check.mjs: a literal held in a constant and used as hasText (ui-literals.py's ASSIGNED case).
printf 'const wanted = `旧版镜像（${seed}）`;\nawait row.locator("code").filter({ hasText: wanted }).waitFor();\n' > "$T/ui-probe.mjs"
python3 -I "$LIB/smoke/ui-literals.py" --list "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs" > "$T/pv-literals.txt"
awk '{ print "export const t = \"" $0 "\";" }' "$T/pv-literals.txt" > "$PV/client/src/renderer/all.ts"
ok 'ui-literals.py：ui-check 与探针的界面字面量都在客户端源码里 → 0' python3 -I "$LIB/smoke/ui-literals.py" --root "$PV/client/src" "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs"
sed -i '/Bundle 版本/d; /旧版镜像/d' "$PV/client/src/renderer/all.ts"
UL_OUT=$(python3 -I "$LIB/smoke/ui-literals.py" --root "$PV/client/src" "$LIB/smoke/ui-check.mjs" "$T/ui-probe.mjs" 2>&1)
UL_RC=$?
ok 'ui-literals.py：改名后的按钮与常量（dev.27 的「主机版本」→「Bundle 版本」那类）一次全列出来 → 1' bash -c '[[ $1 == 1 && $2 == *"Bundle 版本"* && $2 == *"旧版镜像（"* ]]' _ "$UL_RC" "$UL_OUT"
printf 'await page.getByText(`Bundle 版本 0.3.0-rc.1`).waitFor();\n' > "$T/ui-rc.mjs"
eq 'ui-literals.py：rc 版本号与 dev 版本号一样是数据，不是界面文字' 'Bundle 版本' python3 -I "$LIB/smoke/ui-literals.py" --list "$T/ui-rc.mjs"
ok 'ui-literals.py：真 V 的客户端源码里能找到全部字面量（冻结前的状态）' python3 -I "$LIB/smoke/ui-literals.py" --root "$APPS/client/src" "$LIB/smoke/ui-check.mjs"
PC_OUT=$(env PF_RELEASE_CONFIG="$T/release.env" bash "$KIT/precheck.sh" --product-root "$PV" --work "$T/pc" 2>&1)
PC_RC=$?
ok 'precheck.sh：冻结前对 V 跑 R 的检查（verify-mac 静态、界面字面量、开关清单、冒烟脚本语法），失败一次全列出，退出码 1' bash -c '
  [[ $1 == 1 ]] && [[ $2 == *"verify-mac 静态"* && $2 == *"界面字面量"* && $2 == *"开关清单"* && $2 == *"冒烟脚本"* ]] &&
  [[ $2 == *"FAIL"*"界面字面量"* ]]' _ "$PC_RC" "$PC_OUT"
ok 'precheck.sh：报告写进 --work 目录' test -s "$T/pc/report.txt"
ok 'precheck.sh --help：用法' bash -c 'PF_RELEASE_CONFIG=$1 bash "$2" --help 2>&1 | grep -q -- "--ui-host"' _ "$T/release.env" "$KIT/precheck.sh"

# ---------------------------------------------------------------- RELFLOW D: per-step timeout and stall detection
# run_watched (lib/common.sh) runs each step in a session of its own: a step that works too long (124) or shows no
# progress (125: no log growth, no progress-file change, no read/write by its processes) is stopped as a whole and says
# why; waiting for a lock is neither. Tiny limits and a 0.1 s tick here.
WD=$T/wd
mkdir -p "$WD"
wd() {   # wd NAME TIMEOUT STALL CMD...: run_watched into WD/NAME.log; prints "rc <seconds>"
  local name=$1 t0 rc
  shift
  t0=$SECONDS
  RELEASE_WATCH_TICK=0.1 RELEASE_WATCH_GRACE=1 run_watched "$WD/$name.log" "$@"
  rc=$?
  echo "$rc $((SECONDS - t0))"
}
eq '看门狗：正常结束 → 命令自己的退出码，输出进日志' '3 out' bash -c '. "$1"; RELEASE_WATCH_TICK=0.1 run_watched "$2/ok.log" 10 5 bash -c "echo out; exit 3"; echo "$? $(cat "$2/ok.log")"' _ "$LIB/common.sh" "$WD"
read -r WD_RC WD_S <<< "$(wd timeout 1 30 sleep 30)"
ok '看门狗：超时 → 124，不等命令自己结束' test "$WD_RC" = 124 -a "$WD_S" -le 5
ok '看门狗：超时的原因写进 .watchdog 与日志（含当时的进程）' bash -c 'grep -q "超时" "$1.watchdog" && grep -q "看门狗" "$1" && grep -q "sleep 30" "$1"' _ "$WD/timeout.log"
read -r WD_RC WD_S <<< "$(wd stall 30 1 sleep 30)"
ok '看门狗：没有任何进展 → 125（停滞）' test "$WD_RC" = 125 -a "$WD_S" -le 5
ok '看门狗：停滞的原因写进 .watchdog' grep -q '停滞' "$WD/stall.log.watchdog"
read -r WD_RC _ <<< "$(wd cpu 30 1 python3 -I -c 'while True: pass')"
ok '看门狗：只耗 CPU、不读不写也不输出（正则回溯那种卡住）→ 125' test "$WD_RC" = 125
read -r WD_RC _ <<< "$(wd logging 30 1 bash -c 'for i in 1 2 3 4 5 6 7 8; do echo "line $i"; sleep 0.3; done')"
ok '看门狗：日志在长 → 不算停滞（总时长超过停滞阈值仍然 0）' test "$WD_RC" = 0
head -c 1048576 /dev/urandom > "$WD/blob"
read -r WD_RC _ <<< "$(wd reading 30 1 python3 -I -c '
import sys, time
t = time.time()
while time.time() - t < 2.5:
    open(sys.argv[1], "rb").read(); time.sleep(0.2)' "$WD/blob")"
ok '看门狗：不输出但在读文件（rchar）→ 不算停滞' test "$WD_RC" = 0
read -r WD_RC _ <<< "$(wd marker 30 1 python3 -I -c '
import os, time
t = time.time()
while time.time() - t < 2.5:
    os.utime(os.environ["RELEASE_PROGRESS_FILE"]) if os.path.exists(os.environ["RELEASE_PROGRESS_FILE"]) else open(os.environ["RELEASE_PROGRESS_FILE"], "w").close(); time.sleep(0.3)')"
ok '看门狗：显式进度标记（RELEASE_PROGRESS_FILE 的修改时间）→ 不算停滞' test "$WD_RC" = 0
( flock 9; sleep 3 ) 9> "$WD/lock" &
WD_HOLDER=$!
sleep 0.3
read -r WD_RC _ <<< "$(wd lockwait 2 1 flock "$WD/lock" true)"
wait "$WD_HOLDER"
ok '看门狗：等锁（flock 还没有子进程）既不算停滞也不计入超时' test "$WD_RC" = 0
ok '看门狗：等锁的时间写进日志' grep -q '等锁' "$WD/lockwait.log"
read -r WD_RC _ <<< "$(wd tree 1 30 bash -c 'sleep 301 & sleep 302 & wait')"
ok '看门狗：超时后整个会话都停了（孙进程也不留）' bash -c '[[ $1 == 124 ]] && ! pgrep -f "^sleep 30[12]$" > /dev/null' _ "$WD_RC"
ok '看门狗：每个计划的每一步都有超时与停滞阈值（超时 > 停滞 > 0）' bash -c '. "$1"
  for m in bundle app image full site; do for s in $(plan_for "$m"); do
    read -r t st <<< "$(step_limits "$s")"; [[ $t =~ ^[0-9]+$ && $st =~ ^[0-9]+$ && $t -gt $st && $st -gt 0 ]] || { echo "$m $s: $t $st"; exit 1; }
  done; done' _ "$LIB/common.sh"
ok '看门狗：阈值高于 dev.27 每步最长耗时的 2 倍（steps.tsv）' bash -c '. "$1"
  while IFS=$'"'"'\t'"'"' read -r s rc b e _; do
    [[ $s == \#* ]] && continue
    case $s in smoke-amd64|smoke-arm64|publish-legacy) continue ;; esac   # dev.27 steps dev.30 deleted (old format)
    d=$(( $(date -d "$e" +%s) - $(date -d "$b" +%s) )); read -r t _ <<< "$(step_limits "$s")"
    (( t >= 2 * d )) || { echo "$s 用了 $d 秒，超时只有 $t"; exit 1; }
  done < "$2"' _ "$LIB/common.sh" "$HERE/fixtures/dev27-steps.tsv"
ok 'dev-release.sh 经看门狗跑每一步，失败时打印看门狗的原因' bash -c '
  grep -q "run_watched \"\$log\" \"\$limit_t\" \"\$limit_s\"" "$1" && grep -q "看门狗：" "$1"' _ "$KIT/dev-release.sh"

# ---------------------------------------------------------------- RELFLOW2: release a commit, reuse the gate, rerun failed checks
# A fake checkout FR with this kit at tools/release (as in the monorepo): the real freeze, verify, precheck --gates and
# handoff on it, no network, no Docker; npm, node, unshare and xvfb-run are stubs (VS) that log, build a page, install
# a node_modules and fail the checks VS/fail names.
FR=$T/frepo
mkdir -p "$FR/tools" "$FR/apps/client/src" "$FR/apps/workstation/service" "$FR/apps/workstation/channel/test" \
  "$FR/apps/workstation/migrate-v02" "$FR/apps/site/test" "$FR/workflows/release"
mkdir -p "$FR/tools/release" && tar -C "$KIT" --exclude=./state --exclude=__pycache__ -cf - . | tar -x -C "$FR/tools/release"
printf '{"name": "polyforge", "workspaces": ["apps/client"]}\n' > "$FR/package.json"
printf '{"lockfileVersion": 3, "packages": {"": {}}}\n' > "$FR/package-lock.json"
echo '{}' > "$FR/tsconfig.base.json"
printf 'node_modules/\n' > "$FR/.gitignore"
printf '{"name": "polyforge-client", "version": "0.3.0"}\n' > "$FR/apps/client/package.json"
printf '{"name": "polyforge-station"}\n' > "$FR/apps/workstation/service/package.json"
echo 'export const x = 1;' > "$FR/apps/client/src/a.ts"
echo "export const KNOWN_EXPORTER_SHAS = [];" > "$FR/apps/workstation/migrate-v02/import-v02.mjs"
echo "// exporter v1" > "$FR/apps/workstation/migrate-v02/export-v02.mjs"
printf '#!/bin/sh\nexit 0\n' > "$FR/apps/workstation/channel/test/run-tests.sh"
printf '#!/bin/sh\nexit 0\n' > "$FR/apps/site/test/install-mac.test.sh"
chmod +x "$FR/apps/workstation/channel/test/run-tests.sh" "$FR/apps/site/test/install-mac.test.sh"
echo 'name: release' > "$FR/workflows/release/workflow.yaml"
mkdir -p "$FR/workflows/_shared/scripts" "$FR/.polyforge" && cp "$REPO/workflows/_shared/scripts/env-fingerprint" "$FR/workflows/_shared/scripts/"
printf 'env_umask=022\nenv_tool=bash\n' > "$FR/.polyforge/verify-scope.conf"
ln -s ../client/src/a.ts "$FR/apps/workstation/link.ts"
fr_git() { git -C "$FR" -c user.name=t -c user.email=t@example.invalid "$@"; }
fr_git init -q -b main && fr_git add -A && fr_git commit -qm 'first'
FR_C1=$(git -C "$FR" rev-parse HEAD)
echo 'export const x = 2;' > "$FR/apps/client/src/a.ts"
fr_git commit -qam 'second'
FR_C2=$(git -C "$FR" rev-parse HEAD)
mkdir -p "$FR/node_modules/ignored"   # ignored: a checkout with an install is still clean
FRK=$FR/tools/release
FW=$T/fw
frz() {   # frz [VAR=value...]: the fake checkout's real freeze step into FW (its context as dev-release.sh exports it)
  rm -rf "$FW" && mkdir -p "$FW/l"
  env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" "$@" bash "$FRK/lib/steps/freeze.sh"
}
no 'freeze：HEAD 在分支上（不是专用的 detached 发布 worktree）→ 拒绝' frz
ok 'freeze：拒绝的原因是分支' bash -c 'out=$(env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W="$1/w" L="$1/l" bash "$2/lib/steps/freeze.sh" 2>&1); [[ $out == *"在分支 main 上"* ]]' _ "$T/fw-branch" "$FRK"
fr_git checkout -q --detach
echo x > "$FR/apps/stray"
no 'freeze：工作树有未跟踪文件 → 拒绝' frz
rm "$FR/apps/stray"
no 'freeze：HEAD 不是 --commit → 拒绝' frz WANT_COMMIT="$FR_C1"
ok 'freeze：干净、detached、HEAD = --commit → 整仓 git archive 成快照' frz WANT_COMMIT="$FR_C2" LAST_COMMIT="$FR_C1" LAST_VERSION=0.3.0-dev.28
eq 'freeze：W/source-commit.txt 是 HEAD' "$FR_C2" cat "$FW/w/source-commit.txt"
ok 'freeze：快照是整个提交（apps、根锁文件、tools/release、workflows/release、符号链接），不带被忽略的 node_modules' bash -c '
  [[ -f $1/source/apps/client/package.json && -f $1/source/package-lock.json && -f $1/source/tools/release/dev-release.sh &&
     -f $1/source/workflows/release/workflow.yaml && -L $1/source/apps/workstation/link.ts && ! -e $1/source/node_modules && -s $1/source.tar ]]' _ "$FW/w"
ok 'freeze：指纹清单含 tools/release 与 workflows/release，符号链接单独记' bash -c '
  grep -q "  ./tools/release/dev-release.sh$" "$1/source-files.sha256" && grep -q "  ./workflows/release/workflow.yaml$" "$1/source-files.sha256" &&
  grep -qx "symlink ./apps/workstation/link.ts -> ../client/src/a.ts" "$1/source-symlinks.txt"' _ "$FW/w"
eq 'freeze：与上次发布的提交比（git diff --name-status）' $'M\tapps/client/src/a.ts' cat "$FW/w/source-changes-vs-last.txt"
ok 'freeze：没有上次的提交（dev.28 及以前）→ 说明不比较' bash -c 'frz_out=$(env DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W="$1/w2" L="$1/l" bash "$2/lib/steps/freeze.sh" 2>&1) &&
  [[ $frz_out == *"没有记录提交号"* && ! -e $1/w2/source-changes-vs-last.txt ]]' _ "$FW" "$FRK"
eq 'resume_source_ok：同一个提交' '' bash -c '. "$1"; resume_source_ok "$2" "$2"' _ "$FRK/lib/common.sh" "$FR_C2"
no 'resume_source_ok：改了 tools/release/ 以外 → 拒绝' bash -c '. "$1"; resume_source_ok "$2" "$3"' _ "$FRK/lib/common.sh" "$FR_C1" "$FR_C2"
FRD=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W=/w L=/l bash "$LIB/steps/freeze.sh" 2>&1)
ok 'freeze（dry-run）：git archive 本 checkout 的 HEAD → /w/source.tar → /w/source，不再 rsync 产品树' bash -c '
  [[ $1 == *"git -C $2 archive --format=tar -o /w/source.tar $3"* && $1 == *"tar -x -C /w/source -f /w/source.tar"* && $1 != *rsync* ]]' _ "$FRD" "$REPO" "$(release_head)"
DPD=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W=/w L=/l bash "$LIB/steps/deps.sh" 2>&1)
ok 'deps（dry-run）：仓库根 npm ci（不跑安装脚本），client 的 node_modules/electron 链到根，再装 Electron 二进制' bash -c '
  [[ $1 == *"(cd /w/source && flock "*" npm ci --include=dev --ignore-scripts --no-audit --no-fund) > /l/deps-npm-ci.log"* &&
     $1 == *"ln -s ../../../node_modules/electron /w/source/apps/client/node_modules/electron"* &&
     $1 == *"(cd /w/source/apps/client && node node_modules/electron/install.js)"* && $1 != *"npm --prefix"* ]]' _ "$DPD"
# rc.1: a release shell's umask 077 left node_modules 0700/0600, and images' in-image tests (node, 1000:1000, the
# snapshot's node_modules mounted) could not resolve @polyforge/harness; a deps re-run kept the 0700 directory (npm ci
# empties node_modules, it does not recreate it). The kit runs under umask 022 now (dev-release.sh, precheck.sh: the
# entry cases below); snapshot_deps still starts from a clean tree. The stub npm ci writes as npm does (umask, an existing directory
# kept); the stub node is electron's install.js (the binary under the root's node_modules/electron, through the link).
SD=$T/sdeps
mkdir -p "$SD/bin" "$SD/src/apps/client" "$SD/src/packages/harness"
echo '{"packages": {"": {}, "apps/client": {}, "packages/harness": {}, "node_modules/electron": {}}}' > "$SD/src/package-lock.json"
printf '#!/bin/sh\nmkdir -p node_modules/@polyforge/harness node_modules/electron && echo {} > node_modules/@polyforge/harness/package.json\n' > "$SD/bin/npm"
printf '#!/bin/sh\nmkdir -p node_modules/electron/dist && printf "#!/bin/sh\\n" > node_modules/electron/dist/electron && chmod +x node_modules/electron/dist/electron\n' > "$SD/bin/node"
chmod +x "$SD/bin/npm" "$SD/bin/node"
# an earlier install under umask 077: the root's, a workspace's and the client's node_modules 0700, a stale entry
(umask 077; mkdir -p "$SD/src/node_modules/stale" "$SD/src/packages/harness/node_modules/x" "$SD/src/apps/client/node_modules" &&
  ln -s ../../../node_modules/electron "$SD/src/apps/client/node_modules/electron")
ok 'snapshot_deps：之前 077 装过（node_modules 0700），在发布工具的 umask 022 下重装成其他用户可读' bash -c '
  . "$1"; umask 022; PATH="$2/bin:$PATH" DRY=0 snapshot_deps "$2/src" "$2/deps" || exit 1
  [[ -z $(find "$2/src/node_modules" "$2/src/apps/client/node_modules" \( -type d ! -perm -o=rx -o ! -type d ! -type l ! -perm -o=r \) -print -quit) &&
     $(stat -c %a "$2/src/node_modules") == 755 && $(stat -c %a "$2/src/node_modules/@polyforge/harness/package.json") == 644 ]]' _ "$LIB/common.sh" "$SD"
ok 'snapshot_deps：重装前清掉旧的 node_modules（根与各 workspace 的），Electron 二进制经 client 的链接就位' bash -c '
  [[ ! -e $1/src/node_modules/stale && ! -e $1/src/packages/harness/node_modules && -L $1/src/apps/client/node_modules/electron &&
     -x $1/src/apps/client/node_modules/electron/dist/electron ]]' _ "$SD"
ok 'deps（dry-run）：先删掉 node_modules 再 npm ci' bash -c '[[ $1 == *"$ rm -rf /w/source/node_modules"*"npm ci --include=dev"* ]]' _ "$DPD"
PFD=$(DRY=1 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=x W=/w L=/l bash "$LIB/steps/pf.sh" 2>&1)
ok 'pf（dry-run）：TS pf 由快照的 build.mjs 打一份给两种架构；每架构 make dev-build 出 aihub；workflows 与两个 skill 取自同一 tar' bash -c '
  [[ $1 == *"tar -x -C /w/pf-src -f /w/source.tar"* && $1 == *"node /w/source/packages/pf-cli/scripts/build.mjs --outfile /w/pf-artifact/pf.js --version v0.3.0-dev.29 --commit $2"* &&
     $1 == *"cp /w/pf-artifact/pf.js /w/pf-artifact/arm64/pf"* && $1 == *"cp /w/pf-artifact/pf.js /w/pf-artifact/amd64/pf"* &&
     $1 == *"make -C /w/pf-src dev-build VERSION=v0.3.0-dev.29 COMMIT=$2 OUT=/w/pf-artifact/amd64/aihub"* && $1 != *"OUT=/w/pf-artifact/amd64/pf"* &&
     $1 == *"tar -x -C /w/pf-artifact/arm64 -f /w/source.tar workflows skills/polyforge skills/output-format"* &&
     $1 == *"arm64/skills/output-format/SKILL.md 就位"* && $1 != *PF_KIND* && $1 != *"git -C"* ]]' _ "$PFD" "$(release_head)"
ok 'verify（dry-run）：不再复制 pi-web 夹具（整仓快照里本来就有），service 在 apps/ 下，先说明复用门禁记录' bash -c '
  [[ $1 != *"pi-web"* && $1 == *"(cd /w/source/apps/workstation/service && flock "* && $1 == *"按项复用门禁记录"* && $1 == *"build:web -- --outDir /w/web"* ]]' _ "$VF"
eq 'VERIFY_ITEMS：verify 的 14 项' 14 bash -c '. "$1"; echo "${#VERIFY_ITEMS[@]}"' _ "$LIB/common.sh"
ok 'verify-items.sh：每个 VERIFY_ITEMS 都有命令，未知子项报错' bash -c '. "$1"; . "$2"; DRY=1 VERIFY_OUT=/o
  for n in "${VERIFY_ITEMS[@]}"; do [[ $(verify_item "$n" /s /w) == *"> /o/$n.log"* ]] || exit 1; done; ! verify_item nope /s /w 2> /dev/null' _ "$LIB/common.sh" "$LIB/verify-items.sh"

# verify on FW/w (frozen above), with stubs: npm and node log every call (VS/calls) and fail the tokens of VS/fail
VS=$T/vs
mkdir -p "$VS/bin"
cat > "$VS/bin/npm" <<'SH'
#!/usr/bin/env bash
# fake npm: --version; ci installs a node_modules (electron, playwright); build:web writes a page; VS/fail names failures
[[ $1 == --version ]] && { echo 11.0.0; exit 0; }
echo "npm $* @ $PWD" >> "$VS/calls"
if [[ $1 == ci ]]; then
  mkdir -p node_modules/electron/dist node_modules/playwright node_modules/playwright-core
  printf '#!/bin/sh\n' > node_modules/electron/dist/electron && chmod +x node_modules/electron/dist/electron
  echo '{"version": "1.61.1"}' > node_modules/playwright-core/package.json
fi
if [[ $2 == build:web ]]; then
  for ((i = 1; i <= $#; i++)); do [[ ${!i} == --outDir ]] && { j=$((i + 1)); out=${!j}; }; done
  mkdir -p "$out/assets" && echo '<html>' > "$out/index.html" && cat "$VS/page.js" > "$out/assets/index.js" 2> /dev/null
fi
! grep -qxF -- "${2:-$1}" "$VS/fail" 2> /dev/null
SH
cat > "$VS/bin/node" <<'SH'
#!/usr/bin/env bash
# fake node: --version; --test runs log their files and fail when VS/fail names one of their words
[[ $1 == --version ]] && { echo v24.99.0; exit 0; }
echo "node $* @ $PWD" >> "$VS/calls"
while read -r t; do [[ -n $t && " $* " == *"$t"* ]] && exit 1; done < <(cat "$VS/fail" 2> /dev/null)
exit 0
SH
printf '#!/bin/sh\nwhile [ "$1" != netns ]; do shift; done\nshift\nexec "$@"\n' > "$VS/bin/unshare"
printf '#!/bin/sh\n[ "$1" = -a ] && shift\nexec "$@"\n' > "$VS/bin/xvfb-run"
chmod +x "$VS/bin/"*
: > "$VS/fail"
# the frozen snapshot installed as the deps step leaves it (snapshot_deps with the stub npm)
(cd "$FW/w/source" && env VS="$VS" "$VS/bin/npm" ci > /dev/null)
mkdir -p "$FW/w/source/apps/client/node_modules" && ln -s ../../../node_modules/electron "$FW/w/source/apps/client/node_modules/electron"
vrf() {   # vrf [VAR=value...]: the real verify step on FW/w with the stubs (two lanes whatever the load); its output on stdout
  env PATH="$VS/bin:$PATH" VS="$VS" DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" \
    VERIFY_PARALLEL_MAX_LOAD=100000 "$@" bash "$FRK/lib/steps/verify.sh"
}
VRF_OUT=$(vrf 2>&1)
ok 'verify：没有门禁记录 → 14 项与 build:web 全跑（两路并行），全 0' bash -c '[[ $1 == *"核心验证两路并行"*"核心验证全部 0"* ]]' _ "$VRF_OUT"
ok 'verify：exit-codes 有 15 项，都是本次运行（run）' bash -c '[[ $(wc -l < "$1/exit-codes.tsv") == 15 && $(cut -f6 "$1/exit-codes.tsv" | sort -u) == run ]] && test -s "$2/web/index.html"' _ "$FW/l/verify" "$FW/w"
cut -f1,2 "$FW/l/verify/exit-codes.tsv" | sort > "$T/codes-parallel"
VRF_OUT=$(vrf VERIFY_PARALLEL=0 2>&1)
ok 'verify：VERIFY_PARALLEL=0 → 串行，各项与退出码同两路并行时一样' bash -c '
  [[ $1 == *"核心验证串行"* ]] && cmp -s "$2" <(cut -f1,2 "$3/exit-codes.tsv" | sort)' _ "$VRF_OUT" "$T/codes-parallel" "$FW/l/verify"
eq 'verify：本次的门禁指纹（提交、锁文件、Node、npm、Go、Playwright、环境）' "commit lock node npm go playwright env.umask env.user env.home env.engine env.tool.bash" bash -c 'cut -f1 "$1" | tr "\n" " " | sed "s/ $//"' _ "$FW/l/verify/fingerprint.txt"
echo test:browser > "$VS/fail"
VRF_OUT=$(vrf 2>&1)
VRF_RC=$?
ok 'verify：test-browser 失败 → 步骤失败，提示只重跑它' bash -c '[[ $1 != 0 && $2 == *"--resume verify --only test-browser"* ]]' _ "$VRF_RC" "$VRF_OUT"
: > "$VS/calls"
no 'verify --only test-unit（失败的 test-browser 沿用本次结果）→ 仍失败' vrf VERIFY_ONLY=test-unit
ok 'verify --only test-unit：只跑了 test:unit' bash -c '[[ $(cat "$1") == "npm run test:unit @ "*"/apps/client" ]]' _ "$VS/calls"
: > "$VS/fail"; : > "$VS/calls"
ok 'verify --only test-browser（修好后）→ 只重跑它，全部 0 才通过' vrf VERIFY_ONLY=test-browser
ok 'verify --only：只调用了 test:browser，其余沿用' bash -c '[[ $(wc -l < "$1") == 1 ]] && grep -q "npm run test:browser" "$1"' _ "$VS/calls"
ok 'verify --only：每项最后一行都是 0' bash -c '[[ -z $(awk -F "\t" "{ rc[\$1] = \$2 } END { for (n in rc) if (rc[n] != 0) print n }" "$1") ]]' _ "$FW/l/verify/exit-codes.tsv"
no 'verify --only 未知子项 → 拒绝' vrf VERIFY_ONLY=nope
cp "$FW/l/verify/snapshot.txt" "$T/snapshot.keep"; echo other > "$FW/l/verify/snapshot.txt"
no 'verify --only：快照与上次结果不同 → 拒绝（去掉 --only 全量跑）' vrf VERIFY_ONLY=test-browser
cp "$T/snapshot.keep" "$FW/l/verify/snapshot.txt"
vrf_um() { umask "$1"; shift; vrf "$@"; }   # vrf_um MASK [VAR=value...]: vrf under another umask
VO_OTHER=0022; [[ $(umask) != 0022 ]] || VO_OTHER=0077
no 'verify --only：umask 与本次运行那时不同（环境变了）→ 拒绝（去掉 --only 全量跑）' vrf_um "$VO_OTHER" VERIFY_ONLY=test-browser
ok 'verify --only：拒绝时说出哪一行环境不同' bash -c '[[ $1 == *"工具链或环境与那次不同（env.umask"* ]]' _ "$(vrf_um "$VO_OTHER" VERIFY_ONLY=test-browser 2>&1)"
# the gate record: written by precheck.sh --gates (below) or by hand here from a passing run's codes
vrf > /dev/null 2>&1
REC=$RELEASE_GATE_RECORDS/$FR_C2.txt
grep -v '^build-web	' "$FW/l/verify/exit-codes.tsv" > "$T/codes14"
gate_record_write "$REC" "$FW/l/verify/fingerprint.txt" "$T/codes14" /gate-work
ok 'gate_record_write：每项一行，带来源（run）' bash -c '[[ $(grep -c "^item	.*	run$" "$1") == 14 ]]' _ "$REC"
eq 'toolchain-fingerprint.sh：锁文件、Node、npm、Go、Playwright，再接环境（gate_fingerprint 在提交之后接它）' "lock node npm go playwright env.umask env.user env.home env.engine env.tool.bash" \
  bash -c 'bash "$1" "$2" | cut -f1 | tr "\n" " " | sed "s/ $//"' _ "$LIB/toolchain-fingerprint.sh" "$FW/w/source"
# Per-check reuse (owner 12-05): what a changed path is an input of (lib/verify-items.sh)
vh() { bash -c '. "$1"; . "$2"; verify_hits "$3"' _ "$LIB/common.sh" "$LIB/verify-items.sh" "$1"; }
eq 'verify_hits：test-local 自己的测试文件只是 test-local 的输入' test-local vh apps/client/test/local-workstation-smoke.mjs
eq 'verify_hits：别的客户端测试只属于各自的项（.test.ts 另算进 typecheck）' 'typecheck test-unit' vh apps/client/test/app-menu.test.ts
ok 'verify_hits：apps/client/src 的文件是全部 6 个客户端项的输入' bash -c '
  for n in typecheck test-unit test-browser test-e2e-workstation test-desktop test-local; do [[ " $1 " == *" $n "* ]] || exit 1; done' _ "$(vh apps/client/src/main/index.ts)"
ok 'verify_hits：锁文件与 kit 的 verify-items.sh 是每一项的输入' bash -c '[[ $(wc -w <<< "$1") == 14 && $(wc -w <<< "$2") == 14 ]]' _ \
  "$(vh package-lock.json)" "$(vh tools/release/lib/verify-items.sh)"
eq 'verify_hits：docs/ 只是 site-test 的输入（首页链到文档的标题），kit 的别的文件不是任何项的输入' 'site-test -' bash -c 'echo "$1 $2"' _ "$(vh docs/install.md)" "$(vh tools/release/lib/smoke/verify-mac.py)"
eq 'verify_hits：site 测试读取的 VM stage 和 Caddy 模板只触发 site-test' 'site-test site-test' bash -c 'echo "$1 $2"' _ \
  "$(vh tools/release/vm/lib/stage.mjs)" "$(vh tools/release/vm/files/Caddyfile.tmpl)"
eq 'verify_hits：归不了类的路径 → ?（全量）' '?' vh somewhere/new-top-level.txt
eq 'verify_hits：service 的测试只属于 service 两项' 'service-typecheck service-test' vh apps/workstation/service/test/store.test.ts
eq 'verify_hits：migrate 测试引到的 service 模块算 migrate-test 的输入' yes bash -c '[[ " $1 " == *" migrate-test "* ]] && echo yes' _ "$(vh apps/workstation/service/import-v02-sessions.ts)"
# What the checks' tests read beyond their own directory (GATESPEED): the shells' sources the client's shims read, the
# boot and launcher sources the client's unit tests run, the export guide the client imports, the transcripts the
# service's adapter tests replay; the gates' runners (tools/test-station.sh, tools/netns-run.sh) for the checks they run.
has() { [[ " $1 " == *" $2 "* ]] && echo yes; }
eq 'verify_hits：安卓外壳的 ShellPolicy.kt 是 test-browser 的输入（android-shim.ts 读它）' yes has \
  "$(vh apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt)" test-browser
eq 'verify_hits：iOS 的 Bridge.swift 是 test-browser 的输入（ios-shim.ts、两个 spec 读它）' yes has \
  "$(vh apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift)" test-browser
eq 'verify_hits：boot/bootloader.mjs 是 test-unit 的输入（bundle-update-reasons.test.ts 跑它）' yes has "$(vh apps/workstation/boot/bootloader.mjs)" test-unit
eq 'verify_hits：apps/brand/ 的图标是 test-unit、test-browser、site-test 的输入' 'yes yes yes' bash -c 'echo $(for n in test-unit test-browser site-test; do [[ " $1 " == *" $n "* ]] && echo yes; done)' \
  _ "$(vh apps/brand/icon-master.svg)"
ok 'verify_hits：客户端 import 的 migrate-v02/export-guide.json 是 6 个客户端项与 service 两项的输入' bash -c '
  for n in typecheck test-unit test-browser test-e2e-workstation test-desktop test-local service-typecheck service-test; do [[ " $1 " == *" $n "* ]] || exit 1; done' \
  _ "$(vh apps/workstation/migrate-v02/export-guide.json)"
eq 'verify_hits：仓库 test/fixtures/transcripts 是 service-test 的输入（adapter 测试回放它）' service-test vh test/fixtures/transcripts/claude-2.1.319/x.jsonl
eq 'verify_hits：tools/test-station.sh 是 station 六项的输入（门禁的 G8 用它跑这六项）' \
  'kiri-bundle-test boot-test launcher-test channel-test migrate-test site-test' vh tools/test-station.sh
eq 'verify_hits：tools/netns-run.sh 是经它跑的 browser、e2e 与 station 四项的输入' \
  'test-browser test-e2e-workstation kiri-bundle-test channel-test migrate-test site-test' vh tools/netns-run.sh
eq 'verify_hits：kiri/engine-gate.mjs、bundle/station-src.ts 是 launcher-test 的输入（hub-run、fixtures 拼路径读它们）' 'yes yes' \
  bash -c 'echo $(for f in "$@"; do [[ " $f " == *" launcher-test "* ]] && echo yes; done)' _ \
  "$(vh apps/workstation/kiri/engine-gate.mjs)" "$(vh apps/workstation/bundle/station-src.ts)"
eq 'verify_hits：playwright.config.ts 也是 test-unit 的输入（playwright-slots.test.ts 读它的 SLOT_PORTS）' yes has \
  "$(vh apps/client/playwright.config.ts)" test-unit
# The guard: every existing path a check's tests name by a relative path (followed through the apps/ modules they reach)
# is one of its inputs (test/inputs-reach.mjs; it reads the globs verify_inputs prints).
for n in "${VERIFY_ITEMS[@]}"; do verify_inputs "$n" | sed "s|^|$n\t|"; done > "$T/inputs.tsv"
# tools/test-station.sh (npm run test:station: the gates' G8, CI) runs the station-side checks by the same commands
ts_cmds() {   # ts_cmds: "name<TAB>wrapper<TAB>command" of each of test-station.sh's suites: what precedes its bash -c
  # ("${netns[@]}" or nothing: whether it runs without a network) and the bash -c '…' argument
  sed -n "s/^ *suite \([a-z-]*\) \(.*\)bash -c '\(.*\)'\$/\1\t\2\t\3/p" "$REPO/tools/test-station.sh"
}
vi_cmds() {   # vi_cmds: the same for verify-items.sh's six station checks (name without -test)
  sed -n "s/^ *sub \(kiri-bundle\|boot\|launcher\|channel\|migrate\|site\)-test \"\$apps\" \(.*\)bash -c '\(.*\)' ;;\$/\1\t\2\t\3/p" "$LIB/verify-items.sh"
}
ok 'test-station.sh：六段的命令（含是否经 netns）与 verify-items.sh 的 station 六项逐字相同' bash -c '[[ $(wc -l <<< "$1") == 6 && "$1" == "$2" ]]' _ "$(ts_cmds)" "$(vi_cmds)"
ok 'test-station.sh：未知的段名 → 退出码 2，一段都不跑' bash -c '
  out=$(timeout 20 bash "$1" kiri-bundle nope 2>&1); rc=$?; [[ $rc == 2 && $out == *"nope"* && $out != *"== test:station"* ]]' _ "$REPO/tools/test-station.sh"
# test-station.sh's two lanes on a fake tree (TS): the script, a netns-run.sh that only runs its command, the scripts the
# suites run, a getconf that says TS_CPUS CPUs (16 unless set), and a node on PATH that logs "start/end <suite>" and
# "pid <suite> <its pid>" to TS_LOG and sleeps (launcher TS_LAUNCHER_SECS, 2 unless set; the others 0.3 s; the sleep's
# argument ends in .0<its pid>, to find it later); TS_FAIL names suites whose node fails
TS=$T/station
mkdir -p "$TS/tools" "$TS/apps/workstation/channel/test" "$TS/apps/site/test" "$TS/bin"
cp "$REPO/tools/test-station.sh" "$TS/tools/"
printf '#!/usr/bin/env bash\nexec "$@"\n' > "$TS/tools/netns-run.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TS/apps/workstation/channel/test/run-tests.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TS/apps/site/test/install-mac.test.sh"
printf '#!/usr/bin/env bash\necho "${TS_CPUS:-16}"\n' > "$TS/bin/getconf"
cat > "$TS/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
case "$*" in
  *launcher*) s=launcher d=${TS_LAUNCHER_SECS:-2} ;; *kiri*) s=kiri-bundle d=0.3 ;; *boot*) s=boot d=0.3 ;;
  *envelope*) s=channel d=0.3 ;; *migrate*) s=migrate d=0.3 ;; *) s=site d=0.3 ;;
esac
printf 'start %s\npid %s %s\n' "$s" "$s" "$$" >> "$TS_LOG"; echo "output of $s"
case $d in *.*) arg=${d}0$$ ;; *) arg=$d.0$$ ;; esac
sleep "$arg"
echo "output of $s, end"; echo "end $s" >> "$TS_LOG"
[[ " ${TS_FAIL:-} " != *" $s "* ]]
EOF_NODE
chmod +x "$TS/tools/test-station.sh" "$TS/tools/netns-run.sh" "$TS/apps/workstation/channel/test/run-tests.sh" \
  "$TS/apps/site/test/install-mac.test.sh" "$TS/bin/node" "$TS/bin/getconf"
# $TS/run.sh ARGS...: the fake tree's test-station.sh (stdout and stderr), TMPDIR $TS/tmp; its log in $TS/station.log.
# Its timeout runs in the foreground (no process group of its own), so a timeout around run.sh reaches every process.
mkdir -p "$TS/tmp"
printf '%s\n' '#!/usr/bin/env bash' 'here=$(dirname "$0"); : > "$here/station.log"' \
  'PATH="$here/bin:$PATH" TS_LOG=$here/station.log TMPDIR=$here/tmp exec timeout --foreground 60 bash "$here/tools/test-station.sh" "$@" 2>&1' > "$TS/run.sh"
chmod +x "$TS/run.sh"
# ts_alive LOG: the fake node processes (and their sleeps) of LOG's pid lines still running, one per line
ts_alive() {
  local pid
  for pid in $(sed -n 's/^pid [a-z-]* //p' "$1"); do
    kill -0 "$pid" 2> /dev/null && echo "node $pid"
    pgrep -f "^sleep [0-9]*\.[0-9]*0$pid\$" > /dev/null && echo "sleep of $pid"
  done
  return 0
}
export -f ts_alive
ok 'test-station.sh：两路——launcher 与其余五段同时跑，launcher 开跑时 kiri-bundle 还没跑完' bash -c '
  "$1" > /dev/null || exit 1; (( $(grep "^start " "$2" | grep -n "^start launcher$" | cut -d: -f1) <= 2 ))' _ "$TS/run.sh" "$TS/station.log"
eq 'test-station.sh：两路时汇总仍按固定顺序列六段' 'kiri-bundle boot launcher channel migrate site' bash -c '
  tsr_out=$("$1"); sed -n "/^== test:station exit codes$/,\$p" <<< "$tsr_out" | tail -n +2 | cut -d" " -f1 | tr "\n" " " | sed "s/ $//"' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：两路时先说日志目录，每段跑完才整段打印，段头写退出码和秒数，两路的输出不交错' bash -c '
  out=$("$1") || exit 1
  [[ $(head -n 1 <<< "$out") == "== test:station: each suite'"'"'s output also goes to "*"/<suite>.log as it runs" ]] || exit 1
  for s in kiri-bundle boot launcher channel migrate site; do
    grep -A2 "^== test:station $s (exit 0, [0-9]*s)$" <<< "$out" | tail -n 2 | tr "\n" "|" | grep -qx "output of $s|output of $s, end|" || exit 1
  done' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：两路时某段失败（boot）→ 退出码 1，汇总里它是 1，其余各段照跑' bash -c '
  out=$(TS_FAIL=boot "$1"); rc=$?
  [[ $rc == 1 && $out == *$'"'"'\nboot         1   '"'"'* && $(grep -c "^end " "$2") == 6 ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：TEST_STATION_SERIAL=1 → 依次跑，顺序同六段' bash -c '
  TEST_STATION_SERIAL=1 "$1" > /dev/null || exit 1
  [[ $(grep "^start " "$2" | cut -d" " -f2 | tr "\n" " ") == "kiri-bundle boot launcher channel migrate site " ]] &&
    [[ $(grep "^end " "$2" | sed -n "1,2p" | tr "\n" " ") == "end kiri-bundle end boot " ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：不到 8 个 CPU → 依次跑' bash -c '
  TS_CPUS=4 "$1" > /dev/null || exit 1
  [[ $(grep "^start " "$2" | cut -d" " -f2 | tr "\n" " ") == "kiri-bundle boot launcher channel migrate site " ]]' _ "$TS/run.sh" "$TS/station.log"
ok 'test-station.sh：只要 launcher → 不分两路，输出照常实时打印' bash -c '
  out=$("$1" launcher) || exit 1; [[ $(head -n 2 <<< "$out" | tr "\n" "|") == "== test:station launcher|output of launcher|" ]]' _ "$TS/run.sh" "$TS/station.log"
for sig in TERM INT; do
  ok "test-station.sh：两路时被超时（$sig）结束 → 没跑完的 launcher 的输出照样打出（interrupted），没有遗留进程和临时目录" bash -c '
    out=$(TS_LAUNCHER_SECS=30 timeout -s "$3" 3 "$1"); rc=$?; sleep 1.5
    left=$(ts_alive "$2")
    [[ $rc == 124 && -z $left && $out == *"== test:station launcher (interrupted)"$'"'"'\n'"'"'"output of launcher"* &&
      $out != *"output of launcher, end"* && -z $(ls "$4") ]] || { echo "rc=$rc left=$left"; echo "$out"; ls "$4"; exit 1; }' \
    _ "$TS/run.sh" "$TS/station.log" "$sig" "$TS/tmp"
done
ok 'test-station.sh：两路时整组被 SIGKILL → 两路的进程都不剩，日志留在开头说的目录里' bash -c '
  out=$(TS_LAUNCHER_SECS=30 timeout -s KILL 3 "$1"); rc=$?; sleep 1.5
  left=$(ts_alive "$2") dir=$(sed -n "1s|^== test:station: each suite.s output also goes to \(.*\)/<suite>.log as it runs\$|\1|p" <<< "$out")
  [[ $rc == 137 && -z $left && -n $dir ]] && grep -qx "output of launcher" "$dir/launcher.log" ||
    { echo "rc=$rc left=$left dir=$dir"; echo "$out"; exit 1; }
  rm -rf "$dir"' _ "$TS/run.sh" "$TS/station.log"
ok 'verify-items：各项测试经相对路径读到的文件都是该项的输入（inputs-reach.mjs）' node "$HERE/inputs-reach.mjs" "$REPO" "$T/inputs.tsv"
ok 'inputs-reach.mjs：拿掉 site-test 的两个 VM 文件输入会逐一报出漏项' bash -c '
  grep -vE "^site-test[[:space:]]tools/release/vm/(lib/stage.mjs|files/Caddyfile.tmpl)\$" "$2" > "$3"
  (( $(wc -l < "$2") - $(wc -l < "$3") == 2 )) || exit 3
  out=$(node "$1" "$4" "$3"); rc=$?
  [[ $rc == 1 && $out == *"site-test: tools/release/vm/lib/stage.mjs (named in apps/site/test/build.test.mjs)"* &&
    $out == *"site-test: tools/release/vm/files/Caddyfile.tmpl (named in apps/site/test/build.test.mjs)"* ]]' \
  _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-site-missing.tsv" "$REPO"
no 'inputs-reach.mjs：少一条输入（客户端不再读 export-guide.json 的来源）就报出来' bash -c '
  grep -v "export-guide.json" "$2" > "$3" && node "$1" "$4" "$3"' _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-short.tsv" "$REPO"
no 'inputs-reach.mjs：输入表里多一个守护不认识的项（VERIFY_ITEMS 加了项、守护没跟上）就报出来' bash -c '
  { cat "$2"; printf "new-check\tapps/new/*\n"; } > "$3"; out=$(node "$1" "$4" "$3"); rc=$?
  [[ $rc == 1 && $out == *"new-check: a check of"* ]] || exit 0; exit 1' _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-extra.tsv" "$REPO"
ok 'inputs-reach.mjs：拼出来的路径（join(here, "..", …)）也认：删掉 launcher-test 的 engine-gate、station-src 两条就报出这两条' bash -c '
  grep -v "^launcher-test[[:space:]]apps/workstation/\(kiri/engine-gate.mjs\|bundle/station-src.ts\)\$" "$2" > "$3"
  (( $(wc -l < "$2") - $(wc -l < "$3") == 2 )) || exit 3
  out=$(node "$1" "$4" "$3"); rc=$?
  [[ $rc == 1 && $out == *"launcher-test: apps/workstation/kiri/engine-gate.mjs (named in apps/workstation/launcher/test/hub-run.mjs)"* &&
    $out == *"launcher-test: apps/workstation/bundle/station-src.ts (named in apps/workstation/launcher/test/fixtures.mjs)"* ]]' \
  _ "$HERE/inputs-reach.mjs" "$T/inputs.tsv" "$T/inputs-joined.tsv" "$REPO"
# verify_plan on FR: commits made from C2's tree (plumbing; HEAD stays), the record of C2 (14 × 0) as the earlier result
fr_commit() {   # fr_commit PATH CONTENT: a commit on top of C2 that writes PATH; prints it
  local idx=$T/fr-idx blob tree
  rm -f "$idx"
  GIT_INDEX_FILE=$idx git -C "$FR" read-tree "$FR_C2" && blob=$(printf '%s\n' "$2" | git -C "$FR" hash-object -w --stdin) &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --add --cacheinfo "100644,$blob,$1" && tree=$(GIT_INDEX_FILE=$idx git -C "$FR" write-tree) &&
    fr_git commit-tree "$tree" -p "$FR_C2" -m "change $1"
}
vp() {   # vp COMMIT [SRC]: verify_plan's lines for COMMIT (records in RELEASE_GATE_RECORDS) as "name what" pairs; the stub toolchain
  PATH="$VS/bin:$PATH" bash -c '. "$1"; . "$2"; verify_plan "$3" "$4" "$5" && cut -f1,2 "$5" | tr "\t\n" ": " | sed "s/ $//"' _ "$FRK/lib/common.sh" "$FRK/lib/verify-items.sh" "$1" "${2:-$FW/w/source}" "$T/vp.tsv"
}
fr_move() {   # fr_move FROM TO: a commit on top of C2 that moves FROM to TO (same bytes: git's rename detection pairs them)
  local idx=$T/fr-idx tree
  rm -f "$idx"
  GIT_INDEX_FILE=$idx git -C "$FR" read-tree "$FR_C2" &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --add --cacheinfo "100644,$(git -C "$FR" rev-parse "$FR_C2:$1"),$2" &&
    GIT_INDEX_FILE=$idx git -C "$FR" update-index --force-remove "$1" && tree=$(GIT_INDEX_FILE=$idx git -C "$FR" write-tree) &&
    fr_git commit-tree "$tree" -p "$FR_C2" -m "move $1"
}
FR_MOVE=$(fr_move apps/client/src/a.ts docs/a.ts)
FR_DOC=$(fr_commit docs/x.md 'docs only')
FR_GO=$(fr_commit internal/x.go 'package x')   # a path no check reads
FR_LOCALTEST=$(fr_commit apps/client/test/local-workstation-smoke.mjs '// changed smoke')
FR_SRC=$(fr_commit apps/client/src/b.ts 'export const b = 1;')
FR_ODD=$(fr_commit somewhere/new.txt 'what is this')
ok 'verify_plan：同一提交、同一工具链、14 项全 0 → 14 项复用' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 14 ]]' _ "$(vp "$FR_C2")"
# The environment is part of the fingerprint: a record made under another umask (gates under 022, a kit under 077:
# reuse would call the kit's reds green), or one from before the environment was recorded, is reused for nothing.
VP_OTHER=0022; [[ $(umask) != 0022 ]] || VP_OTHER=0077
ok 'verify_plan：同一提交、同一工具链，但现在的 umask 与记录不同 → 14 项全跑，原因写明 env.umask' bash -c '
  [[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]] && grep -q "的环境不同：env.umask $3 ≠ $4" "$2"' _ "$(umask "$VP_OTHER"; vp "$FR_C2")" "$T/vp.tsv" "$(umask)" "$VP_OTHER"
cp "$REC" "$T/rec-env.keep"
grep -v '^env\.' "$T/rec-env.keep" > "$REC"
ok 'verify_plan：记录没有环境行（加环境指纹之前写的）→ 14 项全跑，不复用' bash -c '
  [[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]] && grep -q "的环境不同：env.umask （没有）" "$2"' _ "$(vp "$FR_C2")" "$T/vp.tsv"
cp "$T/rec-env.keep" "$REC"
ok 'verify_plan：只改 docs/ → site-test 跑，其余 13 项复用自 C2 的记录' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 13 && " $1 " == *" site-test:run "* ]] &&
  [[ $(grep -v "^site-test" "$2" | cut -f4 | sort -u) == "$3" ]]' _ "$(vp "$FR_DOC")" "$T/vp.tsv" "$FR_C2"
eq 'verify_plan：只改 test-local 的测试 → 13 项复用、只跑 test-local' 'test-local:run' bash -c 'tr " " "\n" <<< "$1" | grep ":run$"' _ "$(vp "$FR_LOCALTEST")"
eq 'verify_plan：改 apps/client/src → 6 个客户端项与 import 它的 service、migrate 都跑' \
  'typecheck:run test-unit:run test-browser:run test-e2e-workstation:run test-desktop:run test-local:run service-typecheck:run service-test:run migrate-test:run' \
  bash -c 'tr " " "\n" <<< "$1" | grep ":run$" | tr "\n" " " | sed "s/ $//"' _ "$(vp "$FR_SRC")"
ok 'verify_plan：把客户端源码挪进 docs/（git 会认作改名）→ 原路径也算改动，客户端各项都跑' bash -c '
  for n in typecheck test-unit test-browser test-local; do [[ " $1 " == *" $n:run "* ]] || exit 1; done' _ "$(vp "$FR_MOVE")"
ok 'verify_plan：改了归不了类的文件 → 14 项全跑，说出是哪个文件' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]] && grep -q "判断不了的 somewhere/new.txt" "$2"' _ "$(vp "$FR_ODD")" "$T/vp.tsv"
cp -a "$FW/w/source/package-lock.json" "$T/lock.keep"; echo '{"changed": true}' > "$FW/w/source/package-lock.json"
ok 'verify_plan：锁文件不同（工具链指纹不同）→ 14 项全跑' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]] && grep -q "工具链不同" "$2"' _ "$(vp "$FR_DOC")" "$T/vp.tsv"
cp -a "$T/lock.keep" "$FW/w/source/package-lock.json"
ok 'verify_plan：VERIFY_REUSE=0 → 14 项全跑' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]] && grep -q "VERIFY_REUSE=0" "$2"' _ "$(VERIFY_REUSE=0 vp "$FR_DOC")" "$T/vp.tsv"
ok 'verify_plan：门禁台的 GATE_REUSE=0 与发布工具无关（不读它，照常复用）' bash -c '[[ $(grep -o ":reuse" <<< "$1" | wc -l) == 14 ]]' _ "$(GATE_REUSE=0 vp "$FR_GO")"
eq 'verify_plan：判法什么都没输出 → 14 项全跑（不是都复用）' 14 bash -c 'grep -o ":run" <<< "$1" | wc -l' _ "$(PATH="$VS/bin:$PATH" bash -c '
  . "$1"; . "$2"; verify_diff_hits() { :; }; verify_plan "$3" "$4" "$5" && cut -f1,2 "$5" | tr "\t\n" ": "' \
  _ "$FRK/lib/common.sh" "$FRK/lib/verify-items.sh" "$FR_GO" "$FW/w/source" "$T/vp.tsv")"
sed 's/^\(item\ttest-local\t\)0/\11/' "$REC" > "$T/rec-fail.txt"
cp "$T/rec-fail.txt" "$REC"
eq 'verify_plan：那次失败的项（test-local=1）重跑，其余复用' 'test-local:run' bash -c 'tr " " "\n" <<< "$1" | grep ":run$"' _ "$(vp "$FR_GO")"
# lib/item-hits.sh REPO A B (GATESPEED): the same per-check judgement for a dev session's gates, no release config read
ih() {   # ih A B: item-hits.sh on FR without any release config, as "name:what" pairs
  env -u PF_RELEASE_CONFIG bash "$FRK/lib/item-hits.sh" "$FR" "$1" "$2" | cut -f1,2 | tr "\t\n" ": " | sed "s/ $//"
}
ok 'item-hits.sh：同一提交 → 14 项 keep（不读发布配置）' bash -c '[[ $(grep -o ":keep" <<< "$1" | wc -l) == 14 ]]' _ "$(ih "$FR_C2" "$FR_C2")"
eq 'item-hits.sh：只改 test-local 的测试 → 只有 test-local 要跑' 'test-local:run' bash -c 'tr " " "\n" <<< "$1" | grep ":run$"' _ "$(ih "$FR_C2" "$FR_LOCALTEST")"
eq 'item-hits.sh：只改 internal/ → 14 项 keep' 14 bash -c 'grep -o ":keep" <<< "$1" | wc -l' _ "$(ih "$FR_C2" "$FR_GO")"
ok 'item-hits.sh：改了归不了类的文件 → 14 项都跑，原因说出是哪个文件' bash -c '
  out=$(env -u PF_RELEASE_CONFIG bash "$1" "$2" "$3" "$4") && [[ $(grep -c "	run	" <<< "$out") == 14 && $(grep -c "somewhere/new.txt" <<< "$out") == 14 ]]' \
  _ "$FRK/lib/item-hits.sh" "$FR" "$FR_C2" "$FR_ODD"
ok 'item-hits.sh：读不了 diff（没有这个提交）→ 14 项都跑' bash -c '[[ $(grep -o ":run" <<< "$1" | wc -l) == 14 ]]' _ "$(ih "$FR_C2" 0000000000000000000000000000000000000000)"
no 'item-hits.sh：参数不对 → 退出码非 0' env -u PF_RELEASE_CONFIG bash "$FRK/lib/item-hits.sh" "$FR" "$FR_C2"
# The repository's release_check= lines (a work item's light verification runs one when its paths change): each names one
# of verify's checks run by lib/run-check.sh, every path it lists is an input of that check (what L1 ran for a path is what
# the release reuses or reruns for it), or it is the kit's own self-test.
rc_drift() {   # rc_drift CONF: the release_check lines of CONF that drift from verify's checks (nothing: none)
  bash -c '. "$1"; . "$2"
    while IFS="|" read -r name globs cmd; do
      name=${name#release_check=}
      if [[ $name == release-selftest ]]; then [[ $cmd == "bash tools/release/test/run-tests.sh" ]] || echo "$name: $cmd"; continue; fi
      [[ " ${VERIFY_ITEMS[*]} " == *" $name "* ]] || { echo "$name: not a check of verify"; continue; }
      [[ $cmd == "bash tools/release/lib/run-check.sh $name" ]] || echo "$name: $cmd"
      IFS=, read -r -a gs <<< "$globs"
      for g in "${gs[@]}"; do [[ " $(verify_hits "${g//\*/x}") " == *" $name "* ]] || echo "$name: $g is not one of its inputs"; done
    done < <(grep "^release_check=" "$3")' _ "$LIB/common.sh" "$LIB/verify-items.sh" "$1"
}
eq 'release_check：仓库的每一条都对得上 verify 的一项（名字、命令、路径都是它的输入）或发布工具自测' '' rc_drift "$REPO/.polyforge/verify-scope.conf"
eq 'release_check：仓库声明了桌面冒烟、本机主机冒烟、发布工具自测' 'test-desktop test-local release-selftest' \
  bash -c 'sed -n "s/^release_check=\([^|]*\)|.*/\1/p" "$1" | tr "\n" " " | sed "s/ $//"' _ "$REPO/.polyforge/verify-scope.conf"
printf 'release_check=test-local|apps/site/src/*|bash tools/release/lib/run-check.sh test-local\nrelease_check=nope|a/*|bash tools/release/lib/run-check.sh nope\n' > "$T/rc-drift.conf"
ok 'release_check：路径不是那一项的输入、名字不是 verify 的项 → 都报出来' bash -c '
  [[ $1 == *"test-local: apps/site/src/* is not one of its inputs"* && $1 == *"nope: not a check of verify"* ]]' _ "$(rc_drift "$T/rc-drift.conf")"
: > "$VS/calls"; : > "$VS/fail"
ok 'run-check.sh test-unit：在 checkout 上跑 verify 的同一条命令（npm run test:unit），退出码是它的' env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/lib/run-check.sh" test-unit
ok 'run-check.sh：只跑了那一项' bash -c '[[ $(cat "$1") == "npm run test:unit @ $2/apps/client" ]]' _ "$VS/calls" "$FR"
echo test:unit > "$VS/fail"
eq 'run-check.sh：那一项红 → 退出码 1' 1 bash -c 'env PATH="$1/bin:$PATH" VS="$1" bash "$2" test-unit > /dev/null 2>&1; echo $?' _ "$VS" "$FRK/lib/run-check.sh"
: > "$VS/fail"
eq 'run-check.sh：未知的子项 → 退出码 2' 2 bash -c 'bash "$1" nope > /dev/null 2>&1; echo $?' _ "$FRK/lib/run-check.sh"
# a judgement that fails runs every check, never keeps one: item-hits.sh beside a verify-items.sh with a fault appended
FRB=$T/kit-broken
mkdir -p "$FRB/lib" && cp "$FRK/lib/item-hits.sh" "$FRB/lib/"
FR_LAUNCHER=$(fr_commit apps/workstation/launcher/x.mjs 'export {};')
ihb() {   # ihb FAULT A B: ih with FAULT (bash) appended to verify-items.sh
  { cat "$FRK/lib/verify-items.sh"; printf '%s\n' "$1"; } > "$FRB/lib/verify-items.sh"
  env -u PF_RELEASE_CONFIG bash "$FRB/lib/item-hits.sh" "$FR" "$2" "$3" 2> /dev/null | cut -f1,2 | tr "\t\n" ": " | sed "s/ $//"
}
eq 'item-hits.sh：判法什么都没输出 → 14 项都跑（不是都 keep）' 14 bash -c 'grep -o ":run" <<< "$1" | wc -l' _ \
  "$(ihb 'verify_diff_hits() { :; }' "$FR_C2" "$FR_LAUNCHER")"
eq 'item-hits.sh：某项的输入表读不出（引用了没设的变量）→ 14 项都跑，那一项不会因此被复用' 14 bash -c 'grep -o ":run" <<< "$1" | wc -l' _ \
  "$(ihb 'eval "orig_$(declare -f verify_inputs)"; verify_inputs() { [[ $1 != launcher-test ]] || : "$NOPE_UNSET"; orig_verify_inputs "$@"; }' "$FR_C2" "$FR_LAUNCHER")"
gate_record_write "$REC" "$FW/l/verify/fingerprint.txt" "$T/codes14" /gate-work
: > "$VS/calls"
VRF_OUT=$(vrf 2>&1)
ok 'verify：同一提交的门禁记录 14 项全 0 → 按项全部复用，只跑 build:web' bash -c '[[ $2 == *"复用自 ${3:0:12}"* && $(cat "$1") == "npm run build:web"* && $(wc -l < "$1") == 1 ]]' _ "$VS/calls" "$VRF_OUT" "$FR_C2"
ok 'verify：复用时 exit-codes 的 14 项来自记录，reused-from.txt 每项一行（名字、提交、记录）' bash -c '
  [[ $(grep -c "	$2\$" "$1/exit-codes.tsv") == 14 && $(wc -l < "$1/reused-from.txt") == 14 && $(cut -f2,3 "$1/reused-from.txt" | sort -u) == "$3	$2" ]]' \
  _ "$FW/l/verify" "$REC" "$FR_C2"
cp "$T/rec-fail.txt" "$REC"
: > "$VS/calls"
VRF_OUT=$(vrf 2>&1)
ok 'verify：门禁记录里 test-local 是 1 → 只重跑 test-local，其余 13 项复用' bash -c '
  [[ $2 == *"test-local"*"要跑"*"退出码是 1"* && $(grep -c "local-workstation\|test:local" "$1") -ge 1 && $(grep -c "test:browser\|test:unit" "$1") == 0 &&
     $(wc -l < "$3/reused-from.txt") == 13 ]]' _ "$VS/calls" "$VRF_OUT" "$FW/l/verify"
# handoff on FW: the commit in BUILD-INFO and handoff.md, releases.tsv's commit column, LAST_COMMIT for the next freeze
printf '# step\trc\tstarted\tended\tlog\n' > "$FW/w/steps.tsv"
for s in $(plan_for bundle); do [[ $s == handoff ]] || steps_record "$FW/w/steps.tsv" "$s" 0 2026-12-04T00:00:00Z 2026-12-04T00:00:01Z "$FW/l/x.log"; done
gate_record_write "$REC" "$FW/l/verify/fingerprint.txt" "$T/codes14" /gate-work && vrf > /dev/null 2>&1
(env RELEASE_STATE_DIR="$T/ho-state" DRY=0 MODE=bundle VERSION=0.3.0-dev.29 TAG=dev29 PFX=pf286-dev29- W="$FW/w" L="$FW/l" DIST_CHANNEL=dev \
  CREATED=2026-12-04T00:00:00Z PUBLISHED=2026-12-04T00:00:00Z LAST_VERSION=0.3.0-dev.28 LAST_COMMIT="$FR_C1" bash "$FRK/lib/steps/handoff.sh") > "$T/ho.out" 2>&1
ok 'handoff：BUILD-INFO 与 handoff.md 写出提交、主题与相对上次提交的改动，核心验证写明复用的记录' bash -c '
  grep -qx "commit=$2" "$1/BUILD-INFO" && grep -q "提交 \`$2\`（second）" "$1/handoff.md" && grep -q "提交 $3）：1 个文件（M 1" "$1/handoff.md" &&
  grep -q "14 项：14 项复用自 \`${2:0:12}\`" "$1/handoff.md"' _ "$FW/w" "$FR_C2" "$FR_C1"
ok 'handoff：releases.tsv 第 6 列是提交，last-release.env 记 LAST_COMMIT（不再记 pf 制品）' bash -c '
  [[ $(tail -n 1 "$1/releases.tsv" | cut -f6) == "$2" ]] && grep -qx "LAST_COMMIT=$2" "$1/last-release.env" && ! grep -q LAST_PF "$1/last-release.env"' _ "$T/ho-state" "$FR_C2"
ok 'handoff：BUILD-INFO 的 channel 是分发频道，没有 dev2 老格式的行；handoff.md 不再提旧频道（老服务器、/bundle/dev*）' bash -c '
  grep -q "^bundle=0.3.0-dev.29 channel=dev mode=bundle$" "$1/BUILD-INFO" && grep -q "^bundle\.amd64\.envelope=" "$1/BUILD-INFO" &&
  ! grep -q "^bundle\.[a-z0-9]*\.dev2=" "$1/BUILD-INFO" && ! grep -q "^| dev2 老格式 \|老格式双发到" "$1/handoff.md" &&
  ! grep -q "/bundle/dev\|pf286-dev-bundle-http\|老服务器" "$1/handoff.md"' _ "$FW/w"
ok 'handoff：bundle 列出共享 AIHub 的两个镜像存档与部署包（aihub/<arch>，polyforge#302）' bash -c '
  grep -q "^| 共享 AIHub 镜像 amd64（.*/channels/dev/aihub/amd64/polyforge-aihub-0.3.0-dev.29-amd64.tar.zst" "$1/handoff.md" &&
  grep -q "^| 共享 AIHub 镜像 arm64（.*/channels/dev/aihub/arm64/polyforge-aihub-0.3.0-dev.29-arm64.tar.zst" "$1/handoff.md" &&
  grep -q "^| 共享 AIHub 部署包 | .*/channels/dev/aihub/{amd64,arm64}/polyforge-aihub-deploy-0.3.0-dev.29.tar.gz" "$1/handoff.md"' _ "$FW/w"

# precheck.sh --gates on the fake checkout: the same 14 commands on an archive of HEAD, the record verify reuses
printf 'const s = "主机";\n' > "$VS/page.js"
: > "$VS/calls"
rm -f "$RELEASE_GATE_RECORDS"/*.txt   # nothing to reuse: precheck runs the 14 and writes the record
PCG_OUT=$(env PATH="$VS/bin:$PATH" VS="$VS" VERIFY_PARALLEL_MAX_LOAD=100000 bash "$FRK/precheck.sh" --work "$T/pcg" --gates 2>&1)
ok 'precheck --gates：第 8 项通过，记录写进 GATE_RECORDS/<HEAD>.txt' bash -c '[[ $1 == *"PASS  8 集成门禁"* ]] && grep -q "^item	site-test	0	" "$2"' _ "$PCG_OUT" "$RELEASE_GATE_RECORDS/$FR_C2.txt"
ok 'precheck --gates：在 HEAD 的归档里先 npm ci（根），再跑 14 项' bash -c '
  grep -q "^npm ci --include=dev --ignore-scripts --no-audit --no-fund @ $1/gates/source$" "$2" && grep -q "npm run test:e2e:workstation @ $1/gates/source/apps/client" "$2" &&
  [[ $(grep -c "^item	" "$3") == 14 ]]' _ "$T/pcg" "$VS/calls" "$RELEASE_GATE_RECORDS/$FR_C2.txt"
ok 'precheck：第 6 项构建页面后扫禁用字样（干净的页面通过），第 7 项没有上次发布可比' bash -c '[[ $1 == *"PASS  6 页面禁用字样"* && $1 == *"PASS  7 迁移导出器登记"* ]]' _ "$PCG_OUT"
rm -f "$FW/l/verify/reused-from.txt"
: > "$VS/calls"
VRF_OUT=$(vrf 2>&1)
ok 'verify 复用 precheck --gates 写的记录（同一提交、同一工具链）' bash -c '[[ $1 == *"复用自 ${3:0:12}，记录 $2"* ]]' _ "$VRF_OUT" "$RELEASE_GATE_RECORDS/$FR_C2.txt" "$FR_C2"
printf 'const s = "工作站"; crypto.randomUUID();\n' > "$VS/page.js"
PCG_OUT=$(env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/precheck.sh" --work "$T/pcg2" 2>&1)
ok 'precheck：页面 JS 含禁用字样 → 第 6 项 FAIL，列出每个字样（冻结前就拦住）' bash -c '
  [[ $1 == *"FAIL  6 页面禁用字样"* && $1 == *"SKIP  8"* ]] && grep -q "含「工作站」" "$2/6.log" && grep -q "含「randomUUID」" "$2/6.log"' _ "$PCG_OUT" "$T/pcg2"
echo x > "$FR/apps/stray"
PCG_OUT=$(env PATH="$VS/bin:$PATH" VS="$VS" bash "$FRK/precheck.sh" --work "$T/pcg3" --gates 2>&1)
ok 'precheck --gates：工作树不干净 → 第 8 项 FAIL，不写记录' bash -c '[[ $1 == *"FAIL  8 集成门禁"* ]] && grep -q "工作树不干净" "$2/8.log"' _ "$PCG_OUT" "$T/pcg3"
rm "$FR/apps/stray"
mkdir -p "$T/lastrun"
printf '%s  ./workstation/migrate-v02/export-v02.mjs\n' "$(printf 'old exporter' | sha256sum | cut -d ' ' -f1)" > "$T/lastrun/source-files.sha256"
no 'exporter_registered：export-v02.mjs 改了而上次的 sha 没登记 → 失败' exporter_registered "$FR/apps/workstation/migrate-v02" "$T/lastrun"
printf "export const KNOWN_EXPORTER_SHAS = ['%s'];\n" "$(printf 'old exporter' | sha256sum | cut -d ' ' -f1)" > "$T/import-ok.mjs"
mkdir -p "$T/mig-ok" && cp "$FR/apps/workstation/migrate-v02/export-v02.mjs" "$T/mig-ok/" && cp "$T/import-ok.mjs" "$T/mig-ok/import-v02.mjs"
ok 'exporter_registered：上次的 sha 已登记 → 通过' exporter_registered "$T/mig-ok" "$T/lastrun"
mkdir -p "$T/page/assets"; echo 'ok' > "$T/page/assets/a.js"
ok 'page_text_scan：干净的页面 JS → 通过' page_text_scan "$T/page"
no 'page_text_scan：没有 assets → 失败（页面没构建）' page_text_scan "$T/nowhere"
ok 'bundle-check 用同一个页面扫描与导出器检查（precheck 冻结前已跑过）' bash -c 'grep -q "page_text_scan \"\$x/web\"" "$1" && grep -q "exporter_registered \"\$migrate\"" "$1"' _ "$LIB/steps/bundle-check.sh"
ok 'preflight：检查发布 worktree 干净、detached、HEAD = --commit；不再有 pf 输入' bash -c '
  grep -q "verdict .发布 worktree 干净" "$1" && grep -q "checkout_detached" "$1" && grep -q "head_is \"\$WANT_COMMIT\"" "$1" && ! grep -q "pf_input\|PF_KIND" "$1"' _ "$LIB/steps/preflight.sh"
ok 'verify-mac.py：发布包在冻结提交的 apps/client/release，asar 取自根 node_modules（workspaces 安装）' bash -c '
  grep -qF "{APPS}/client/release" "$1" && grep -qF "{W}/source/node_modules/.bin/asar" "$1" && ! grep -q "source/client" "$1"' _ "$LIB/smoke/verify-mac.py"
ok '运行上下文不再有 pf 输入（PF_KIND、PF_ARG、LAST_PF_*），有 WANT_COMMIT 与 LAST_COMMIT' bash -c '
  [[ " ${0} " != *" PF_KIND "* && " ${0} " != *" LAST_PF_DIR "* && " ${0} " == *" WANT_COMMIT "* && " ${0} " == *" LAST_COMMIT "* ]]' "${CONTEXT_VARS[*]}"
ok '发布工具不再引用 $V、PF_REPO、FREEZE_DIRS（P = W/source/apps，APPS = 本 checkout 的 apps/）' bash -c '
  ! grep -rnE "\\\$V\b|\\\$\{V\}|PF_REPO|FREEZE_DIRS" "$1" --include="*.sh" --exclude=run-tests.sh --exclude-dir=state' _ "$KIT"

printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
