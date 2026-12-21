#!/usr/bin/env bash
# dev-release.sh: one Polyforge release, always the same steps in the same order (README.md), to one of the public
# distribution channels release, rc and dev (DL_ORIGIN/channels/<channel>, --channel): one pipeline and one signing key
# for all; only the target directory differs. dev-publish publishes the changed series of its six dev-build inputs to
# channel dev.
# A release ships one commit: the HEAD of the checkout this kit lives in, run in a clean, detached release worktree
# (README: 发布 worktree); source, pf and page all come from it. Each step is lib/steps/<step>.sh, run with this run's
# context in its environment, its output in L/steps/<NN>-<step>.log and its exit code in W/steps.tsv; a failed run
# continues with --resume <step>.
#
# Usage: dev-release.sh host|client|full --version V --channel release|rc|dev [--min-client V] [--commit SHA] [--security]
#                       [--resume STEP [--only CHECK,...]] [--until STEP] [--keep-going] [--dry-run]
#        dev-release.sh full --rehearsal --version V --min-client V [--commit SHA] [--until STEP] [--keep-going] [--dry-run]
#        dev-release.sh site --channel release|rc|test [--commit SHA] [--resume STEP] [--until STEP] [--dry-run]
#        dev-release.sh dev-publish --from DIR [--commit SHA] [--resume STEP] [--until STEP] [--dry-run]
#   V       a release version of this line (packages/contract/src/release-order.mjs): 0.3.0, 0.3.0-rc.N; newer than
#           everything live on the channel
#   host    frequent: the native host Bundles (linux-amd64, linux-arm64, darwin-arm64, signed) and the shared AIHub,
#           smoked in a throwaway unprivileged container without systemd or sudo (host-smoke), the channel.
#           Never ships a client.
#   client  rare: the Mac app, the Linux client and the pinned APK, their gates (mac checks, android-smoke,
#           knob-audit), the channel.
#   full    host + client in one run, one version for both.
#   site    only the home page (V/site) changed: build it from the channel's live signed envelopes, diff against the
#           live page, upload only the changed site/ files, rehearse, publish-vm. Never signs or reads the private key,
#           never touches envelopes or the index; --version is the live index's (optional; read from the mirror).
#           --dry-run prints the diff. Nothing changed: stops after stage.
#   dev-publish only the changed series of the six dev-build inputs (and optional AIHub files from `dev-build.sh aihub`)
#           in --from: sign, stage, rehearse, publish-vm, prune-vm on channel dev; no build, preflight or gates; version
#           is read from the inputs and must be newer than the channel's. A fresh run (including --dry-run) refuses when
#           no series differs from the live channel; --resume skips that refusal. A run that publishes the AIHub series
#           creates the annotated tag v<VERSION> locally after publish-vm promote succeeds (never pushed here).
#   --from DIR  dev-publish: directory with the six files, their .sha256 and .content-digest sidecars, and the
#               Android source snapshot; any present AIHub files must be all five with their sidecars
#   --channel CH        the distribution channel to publish (release, rc or dev; no default)
#   --min-client V      host, full (required): the oldest client release the host Bundles accept (.release.json
#                       minClient); a client below it is told to update first
#   --commit SHA        the commit this release must be: HEAD must be it (preflight, freeze); default: whatever HEAD is
#   --resume STEP       continue the newest run of this version from STEP (every earlier step must have ended 0); past
#                       the freeze HEAD must still be the frozen commit, or differ from it only in tools/release/**
#   --only CHECK,...    with --resume verify: run only these verify checks again (VERIFY_ITEMS, build-web), keep this
#                       run's last result of every other one; verify passes when all are 0
#   --until STEP        stop after STEP (e.g. rehearse: everything built, checked and rehearsed, nothing published;
#                       the owner approves, then --resume publish-vm)
#   --keep-going        a failed smoke (keep_going_step: host-smoke, android-smoke) is recorded and the following smokes
#                       still run; the run stops before the next other step with every failure listed
#   --dry-run           print every step's commands and arguments; nothing runs, nothing is written
#   --security          the envelopes this run signs say security: true
#   --rehearsal         full only: every step through rehearse on the test channel, signed with a key made for this run
#                       (the release's private key is never read), the VM never asked; then Docker back to the baseline
#                       and the logs scanned, the throwaway key deleted whatever the outcome. Release state and
#                       artifacts are read through copies; no handoff (provenance-ok: handoff is the kit's own
#                       step name). Runs are named <UTC>-286-rh-<tag>-<hex>, apart
#                       from the release's, and never resume: a rehearsal starts over.
# Env: RUN_DIR (with --resume: that run instead of the newest), PF_RELEASE_CONFIG (the release config, lib/config.sh;
#      default ~/.config/polyforge-release/release.env), overrides RELEASE_STATE_DIR, RELEASE_GATE_RECORDS;
#      RELEASE_RUN_LOCK_WAIT (seconds to wait for the one-release-at-a-time lock; default: refuse at once).
# Context variables are consumed by name (env_write, export of CONTEXT_VARS), not read here.
# shellcheck disable=SC2034
set -uo pipefail
# A session Pi Web 0.1.14 started carries NODE_ENV=production: npm ci then leaves out devDependencies and the client's
# test servers run in another mode. Dropped before this script runs its first command (lib/common.sh, which every step
# sources, drops it too).
unset NODE_ENV
# Files the kit writes get the modes the gates and the released packages assume: the umask the repository declares
# (lib/env-settings.sh), whatever the caller's. What must stay private is made so explicitly, not by the umask: W and
# L 0700 (below), the release state and the secret scan's cache 0700 (handoff.sh, gates.sh) — provenance-ok: handoff.sh is the step script's own name.
# shellcheck source=lib/env-settings.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/env-settings.sh"
KIT=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
REPO=$(cd -- "$KIT/../.." && pwd -P)
# shellcheck source=lib/entry.sh
. "$KIT/lib/entry.sh"

usage() {
  sed -n '/^# Usage:/,/^# Env:/p' "$KIT/dev-release.sh" | sed -e 's/^# \{0,1\}//' -e '/^Env:/d' >&2
  exit 2
}
[[ $- != *x* ]] || die '不要在 xtrace（bash -x）下运行：签名命令行不得进日志'

MODE=${1:-}
[[ $MODE == host || $MODE == client || $MODE == full || $MODE == site || $MODE == dev-publish ]] || usage
shift
VERSION='' RESUME='' UNTIL='' DRY=0 cli_channel='' SECURITY=false KEEP_GOING=0 cli_commit='' VERIFY_ONLY='' REHEARSAL=0 MIN_CLIENT='' FROM=''
declare -A seen_value=()
while (( $# )); do
  case $1 in
    --version|--commit|--only|--resume|--until|--channel|--min-client|--from)
      if [[ -z ${2:-} || $2 == -* || -v seen_value[$1] ]]; then
        printf '错误：%s 必须给出一个非空值，且只能给出一次\n' "$1" >&2
        exit 2
      fi
      seen_value[$1]=1
      case $1 in
        --version) VERSION=$2 ;;
        --commit) cli_commit=$2 ;;
        --only) VERIFY_ONLY=$2 ;;
        --resume) RESUME=$2 ;;
        --until) UNTIL=$2 ;;
        --channel) cli_channel=$2 ;;
        --min-client) MIN_CLIENT=$2 ;;
        --from) FROM=$2 ;;
      esac
      shift 2 ;;
    --pf-artifact|--pf-from-git) die "$1 已删除：pf 从发布提交编译（W/source.tar，make dev-build），见 README" ;;
    --dry-run) DRY=1; shift ;;
    --security) SECURITY=true; shift ;;
    --keep-going) KEEP_GOING=1; shift ;;
    --rehearsal) REHEARSAL=1; shift ;;
    -h|--help) usage ;;
    *) die "未知参数：$1" ;;
  esac
done
# shellcheck source=lib/common.sh
. "$KIT/lib/common.sh"
if (( REHEARSAL )); then
  [[ $MODE == full ]] || die '--rehearsal 只用于 full（演练整条发布流程）'
  [[ -z $RESUME ]] || die '演练不续跑：每次从头跑（去掉 --resume）'
  [[ -z $cli_channel || $cli_channel == test ]] || die "演练只发 test 频道（得到 --channel $cli_channel）"
  cli_channel='test'
fi
DEV_RESUMED_VERSION=''
if [[ $MODE == dev-publish ]]; then
  [[ -z $VERSION ]] || die 'dev-publish 从 --from 产物读出版本，不接受 --version'
  [[ -z $cli_channel ]] || die 'dev-publish 只发 dev 频道，不接受 --channel'
  [[ -z $MIN_CLIENT ]] || die 'dev-publish 不接受 --min-client'
  if [[ -n $RESUME ]]; then
    found=${RUN_DIR:-}
    if [[ -z $found ]]; then
      for d in "$SESSIONS"/*-286-dev-*/; do
        [[ -f ${d}release.env ]] || continue
        grep -qx 'MODE=dev-publish' "${d}release.env" || continue
        found=${d%/}
      done
    fi
    [[ -n $found && -f $found/release.env ]] || die "找不到 dev-publish 的运行目录（$SESSIONS/*-286-dev-*），可用 RUN_DIR 指定"
    [[ -n $FROM ]] || FROM=$(sed -n 's/^FROM=//p' "$found/release.env" | head -n 1)
    [[ -n $FROM && -d $FROM ]] || die "--from 目录不存在：${FROM:-<空>}"
    FROM=$(realpath -e -- "$FROM")
    VERSION=$(dev_input_version "$FROM") || die "--from 目录里必须恰有一个版本的产物：$FROM"
    saved=$(sed -n 's/^VERSION=//p' "$found/release.env" | head -n 1)
    [[ -z $saved || $saved == "$VERSION" ]] || die "输入目录的版本 $VERSION 与运行记录的 $saved 不符"
    DEV_RESUMED_VERSION=$saved
  else
    [[ -n $FROM ]] || die 'dev-publish 必须给出 --from <RUN/out>'
    [[ -d $FROM ]] || die "--from 目录不存在：$FROM"
    FROM=$(realpath -e -- "$FROM")
    VERSION=$(dev_input_version "$FROM") || die "--from 目录里必须恰有一个版本的产物：$FROM"
  fi
  cli_channel=dev
fi
if [[ $MODE == site ]]; then   # the run is named after the live index; site files carry no version
  [[ $cli_channel != dev ]] || die 'site 模式拒绝 dev 频道（开发频道没有主页）'
  # a resume names the channel too: its live index version names the run
  [[ " ${PUBLIC_CHANNELS[*]} test " == *" $cli_channel "* ]] ||
    die "--channel 必须给出（${PUBLIC_CHANNELS[*]}、test；得到 '${cli_channel}'）"
  live=$(live_index_version "$MIRROR_ROOT" "$cli_channel") || die '读不到镜像目录里线上 index 的版本'
  [[ -z $VERSION || $VERSION == "$live" ]] || die "site 的 --version 只能是线上 index 的版本 $live（得到 $VERSION）"
  VERSION=$live
  version_valid "$VERSION" || die "线上 index 的版本不合规：$VERSION"
else
  version_in_line "$VERSION" || die "--version 必须是 $LINE 线的发布版本（packages/contract/src/release-order.mjs；得到 '${VERSION}'）"
fi
if [[ $MODE == dev-publish ]]; then
  [[ $(node "$LIB/release-version.mjs" kind "$VERSION" 2> /dev/null) == dev ]] ||
    die "--from 的版本必须是开发版本 X.Y.Z-dev.YYYYMMDD.N（得到 '$VERSION'）"
  [[ -n $DEV_RESUMED_VERSION && $DEV_RESUMED_VERSION == "$VERSION" ]] ||
    dev_version_newer "$MIRROR_ROOT" "$VERSION" || die "版本 $VERSION 不比开发频道已有版本新"
  if [[ -z $RESUME ]]; then
    dev_input_check "$FROM" "$VERSION" || die "dev-publish 输入不符合要求（$FROM）"
    selected=$(dev_selected_series "$FROM" "$VERSION" "$MIRROR_ROOT") || die "dev-publish：读不了输入侧车或线上摘要（$FROM）"
    [[ -n $selected ]] || die 'dev-publish：内容没有变化（native-host/mac-app/linux-client/android/aihub 均与线上一致），拒绝发布'
  fi
fi
if [[ $MODE == client || $MODE == site || $MODE == dev-publish ]]; then
  [[ -z $MIN_CLIENT ]] || die "--min-client 只用于 host 和 full（主机 Bundle 的 minClient）"
elif [[ -z $RESUME ]]; then
  version_valid "$MIN_CLIENT" || die "$MODE 必须给出 --min-client（主机接受的最旧客户端版本；得到 '${MIN_CLIENT}'）"
fi
# The commit: this checkout's HEAD; --commit names the one it must be (resolved to a full sha).
head=$(release_head) || die "$REPO 不是 git checkout：发布工具只发布它所在 checkout 的提交"
WANT_COMMIT=''
if [[ -n $cli_commit ]]; then
  WANT_COMMIT=$(verify_release_commit "$cli_commit" "$head") || exit 1
fi
if [[ -n $VERIFY_ONLY ]]; then
  [[ $RESUME == verify ]] || die '--only 只与 --resume verify 一起用（只重跑 verify 的失败子项）'
  IFS=, read -r -a only <<< "$VERIFY_ONLY"
  for c in "${only[@]}"; do
    [[ " ${VERIFY_ITEMS[*]} build-web " == *" $c "* ]] || die "--only：未知的 verify 子项 $c（可选：${VERIFY_ITEMS[*]} build-web）"
  done
fi
TAG=$(version_tag "$VERSION")
v=${VERSION//./-}
[[ $MODE != site ]] || TAG=site-$cli_channel-${v,,}   # site runs: <UTC>-286-site-rc-0-3-0-rc-4-<hex>, never found by host/full --resume
[[ $MODE != dev-publish ]] || { TAG=dev-${VERSION#*-dev.}; TAG=${TAG//./-}; }
(( ! REHEARSAL )) || TAG=rh-$TAG   # rehearsal runs: <UTC>-286-rh-rc2-<hex>, never found by a release's --resume
PFX=pf286-$TAG-
if (( REHEARSAL )); then read -r -a PLAN <<< "$(rehearsal_plan "$MODE")"; else read -r -a PLAN <<< "$(plan_for "$MODE")"; fi
if [[ -n $UNTIL && " ${PLAN[*]} " != *" $UNTIL "* ]]; then die "--until $UNTIL 不在 $MODE 计划里：${PLAN[*]}"; fi
if ! dry; then   # one release at a time, taken before anything is created (a rehearsal shares the lock)
  exec 9> "$RUN_LOCK"
  if [[ -n ${RELEASE_RUN_LOCK_WAIT:-} ]]; then
    [[ $RELEASE_RUN_LOCK_WAIT =~ ^[0-9]+$ ]] || die "RELEASE_RUN_LOCK_WAIT 要是秒数（得到 '$RELEASE_RUN_LOCK_WAIT'）"
    flock -w "$RELEASE_RUN_LOCK_WAIT" 9 || die "另一次发布 ${RELEASE_RUN_LOCK_WAIT} 秒内没有结束（$RUN_LOCK）"
  else
    flock -n 9 || die "另一次发布正在运行（$RUN_LOCK）"
  fi
fi

# A rehearsal's throwaway key and the copies it reads the release state and artifacts through (rehearsal_context).
link_copy() {   # link_copy SRC DEST: SRC's tree under DEST (0700), hard links when they work, else a copy
  install -d -m 0700 "$2" || return 1
  [[ -d $1 ]] || return 0
  if can_hardlink "$1" "$2"; then cp -al "$1/." "$2/"; else cp -a --reflink=auto "$1/." "$2/"; fi && chmod 0700 "$2"
}
rehearsal_prepare() {
  install -d -m 0700 "$W/rehearsal-key" || return 1
  (umask 077 && openssl genpkey -algorithm ed25519 -out "$W/rehearsal-key/private.pem" 2> /dev/null) || return 1
  openssl pkey -in "$W/rehearsal-key/private.pem" -pubout -out "$W/rehearsal-key/public.pem" 2> /dev/null || return 1
  link_copy "$STATE_DIR" "$W/state" && link_copy "$ARTIFACTS" "$W/artifacts"
}
# rehearsal_finish (EXIT trap of a rehearsal): whatever the outcome, Docker back to the baseline when this run took one
# and its docker-restore step has not passed, and the throwaway private key gone.
rehearsal_finish() {
  dry && return 0
  [[ -n ${W:-} && -d $W ]] || return 0
  if [[ -f $W/baseline-containers.txt && $(steps_last_rc "$W/steps.tsv" docker-restore) != 0 ]]; then
    bash "$LIB/steps/docker-restore.sh" > "$L/steps/rehearsal-restore.log" 2>&1 ||
      say "演练收尾：Docker 没有回到基线（见 $L/steps/rehearsal-restore.log）"
  fi
  rm -rf "$W/rehearsal-key"
}

if [[ -n $RESUME ]]; then
  W=${RUN_DIR:-$(find_run "$SESSIONS" "$TAG")} || true
  [[ -n ${W:-} && -f $W/release.env ]] || die "找不到 $VERSION 的运行目录（$SESSIONS/*-286-$TAG-????），可用 RUN_DIR 指定"
  cli_mode=$MODE cli_version=$VERSION cli_want=$WANT_COMMIT cli_min=$MIN_CLIENT
  env_load "$W/release.env"
  [[ $MODE == "$cli_mode" && $VERSION == "$cli_version" ]] || die "运行目录 $W 是 $MODE $VERSION，与命令行不符"
  [[ -z $cli_min || $cli_min == "$MIN_CLIENT" ]] || die "续跑沿用该运行的 --min-client $MIN_CLIENT，不能换成 $cli_min"
  [[ ${REHEARSAL:-0} == 0 ]] || die "运行目录 $W 是演练：演练不续跑"
  [[ -z $cli_channel || $cli_channel == "$DIST_CHANNEL" ]] || die "续跑沿用该运行的频道 $DIST_CHANNEL，不能换成 $cli_channel"
  WANT_COMMIT=${cli_want:-$WANT_COMMIT}   # a resume may name the commit it expects; else the run's own --commit
  resume_check "$W/steps.tsv" "$RESUME" "${PLAN[@]}" || exit 1
  # Past the freeze (site: the stage) the run goes on with what it froze: HEAD must still be that commit, or differ from
  # it in the kit only (R fixed mid-release: committed, the release worktree moved; plan-repo §3 10).
  freezer=freeze past=0
  [[ $MODE != site ]] || freezer=stage
  for s in "${PLAN[@]}"; do [[ $s == "$RESUME" ]] && break; [[ $s != "$freezer" ]] || past=1; done
  if (( past )) && [[ -f $W/source-commit.txt ]]; then
    frozen=$(head -n 1 "$W/source-commit.txt")
    why=$(resume_source_ok "$frozen" "$head") || die "不能从 $RESUME 续跑：$why；从 $freezer 重跑：--resume $freezer"
    [[ $frozen == "$head" ]] || say "注意：HEAD $head ≠ 冻结的 $frozen，差异只在 tools/release/**：续跑用新的发布工具，快照仍是 $frozen"
    if ! dry; then why=$(checkout_clean) || die "不能续跑：$why"; fi
  fi
  start=$RESUME
else
  [[ " ${PUBLIC_CHANNELS[*]} " == *" $cli_channel "* || ( $cli_channel == test && ( $MODE == site || $REHEARSAL == 1 ) ) ]] ||
    die "--channel 必须给出（${PUBLIC_CHANNELS[*]}；得到 '${cli_channel}'）"
  DIST_CHANNEL=$cli_channel
  name=$(new_run_name "$TAG")
  W=$SESSIONS/$name
  L=$RAW/$name
  CREATED=$(utc)
  PUBLISHED=$CREATED   # every signed payload of this run (package.mjs, stage.mjs) carries it: reruns sign the same bytes
  # The last release (any channel), as its handoff step recorded it (README: 发布状态) — provenance-ok: handoff
# is the kit's own step name.
  [[ $MODE == site || $MODE == dev-publish ]] || env_load "$STATE_DIR/last-release.env" || true
  if (( REHEARSAL )); then trap rehearsal_finish EXIT; fi
  if ! dry; then
    install -d -m 0700 "$W" "$L" || die "建不了 $W 或 $L"   # parents as they are; the run's own two private
    mkdir -p "$L/steps" || die "建不了 $L/steps"
    if (( REHEARSAL )); then rehearsal_prepare || die "演练准备失败（一次性密钥、发布状态与制品的副本）"; fi
    env_write "$W/release.env" "${CONTEXT_VARS[@]}"
    printf '# step\trc\tstarted\tended\tlog\n' > "$W/steps.tsv"
  fi
  start=${PLAN[0]}
fi
(( ! REHEARSAL )) || rehearsal_context
DIST_KEY_NAME=$(dist_key_name "$DIST_CHANNEL")
SMOKE_KEEP_GOING=$KEEP_GOING   # this invocation's choice (not the run's: a resume passes --keep-going again)
# VERIFY_ONLY (--only) is this invocation's too: the verify step reruns only those checks.
export DRY DIST_KEY_NAME SMOKE_KEEP_GOING VERIFY_ONLY "${CONTEXT_VARS[@]}"

if [[ $MODE == site ]]; then
  say "Polyforge 只发主页：频道 $DIST_CHANNEL（线上 index $VERSION）→ $SITE_ORIGIN（不签名、不读私钥、不动信封和 index）"
elif [[ $MODE == dev-publish ]]; then
  say "Polyforge 开发频道发布：$VERSION → 频道 dev（$DL_ORIGIN/channels/dev；输入 $FROM）"
elif (( REHEARSAL )); then
  say "Polyforge 发布演练：$MODE $VERSION → 频道 test（一次性密钥，不读发布私钥，不连 VM；到 rehearse 为止，之后 Docker 回到基线）"
else
  say "Polyforge 发布：$MODE $VERSION → 频道 $DIST_CHANNEL（$DL_ORIGIN/channels/$DIST_CHANNEL）"
fi
say "提交：$head$( [[ -z $WANT_COMMIT ]] || printf '（= --commit）')；$REPO"
say "W=$W"
say "L=$L"
dry && say '（dry-run：只打印命令和参数，不执行、不写任何文件）'
# site runs: W/handoff.md is this summary — provenance-ok: handoff.md and handoff.sh are the kit's own
# artifact and step names (the step is for releases and updates the release state; a page is not one).
site_handoff() {   # site_handoff STATUS
  local cw=$W/channel run=- snap=-
  [[ -f $cw/run ]] && run=$(cat "$cw/run")
  [[ $run != - && -f $MIRROR/snapshots/$run.json ]] && snap=$MIRROR/snapshots/$run.json
  {
    printf '# 只发主页 %s（%s）\n\n' "$DIST_CHANNEL" "$1"
    printf '| 项 | 值 |\n|---|---|\n| 频道 | %s（线上 index %s） |\n| 提交 | %s |\n| run | %s |\n| W | %s |\n| L | %s |\n| 快照（发布前的 VM） | %s |\n\n' \
      "$DIST_CHANNEL" "$VERSION" "$(cat "$W/source-commit.txt" 2> /dev/null || echo -)" "$run" "$W" "$L" "$snap"
    if [[ -f $cw/plan.json ]]; then
      printf '## 主页文件\n\n'
      jq -r '.site as $s | (.pointers | to_entries[] | "- 上传 `\(.key)` \(.value)"), ($s.unchanged[] | "- 未变 `site/\(.)`"),
        ($s.remove[] | "- 删除（发布过、这次不再生成）`site/\(.)`"), ($s.liveOnly[] | "- 只在线上（保留）`site/\(.)`")' "$cw/plan.json"
      printf '\n'
    fi
    printf '## 各步\n\n| 步骤 | rc | 日志 |\n|---|---|---|\n'
    awk -F '\t' '!/^#/ { printf "| %s | %s | `%s` |\n", $1, $2, $5 }' "$W/steps.tsv"
    if [[ $snap != - ]]; then   # the commands verbatim; only the kit, snapshot and channel are filled in
      sed -e "s#@KIT@#$KIT#" -e "s#@SNAP@#$snap#" -e "s#@CH@#$DIST_CHANNEL#g" <<'EOF'

## 回退（VM 与镜像目录都要做）

```sh
. @KIT@/lib/common.sh
snap=@SNAP@
pub_ssh revert @CH@ --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
pfc_at "$MIRROR_ROOT" revert @CH@ --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
```
EOF
    fi
  } > "$W/handoff.md"
}
total=${#PLAN[@]}
i=0 started_plan=0
failed_checks=()   # --keep-going: "step rc log" of the checks that failed so far
resume_hint() {   # STEP [KEEP-GOING]: how to continue this mode's run after fixing a failure
  local extra=''
  [[ -z ${2:-} ]] || extra=' --keep-going'
  if [[ $MODE == dev-publish ]]; then
    printf '修好后续跑：%s/dev-release.sh dev-publish --from %s --resume %s%s' "$KIT" "$FROM" "$1" "$extra"
  else
    printf '修好后续跑：%s/dev-release.sh %s --version %s --resume %s%s' "$KIT" "$MODE" "$VERSION" "$1" "$extra"
  fi
}
keep_going_stop() {   # the checks that failed, all at once; the run stops here
  local f first=''
  say "--keep-going：${#failed_checks[@]} 个检查步骤失败，停在这里（后面的步骤没有运行）："
  for f in "${failed_checks[@]}"; do
    read -r s r l <<< "$f"
    [[ -n $first ]] || first=$s
    say "  - $s rc=$r 日志 $l"
  done
  if (( REHEARSAL )); then say "演练不续跑：修好后从头再跑（--rehearsal）"; exit 1; fi
  if [[ $MODE != dev-publish ]]; then
    bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true
    say "handoff（未完成）：$W/handoff.md"
  fi
  say "$(resume_hint "$first" keep-going)"
  exit 1
}
for step in "${PLAN[@]}"; do
  i=$((i + 1))
  [[ $step == "$start" ]] && started_plan=1
  (( started_plan )) || continue
  if (( ${#failed_checks[@]} )) && ! keep_going_step "$step"; then keep_going_stop; fi
  read -r -a script <<< "$(step_script "$step" "$MODE")"
  if dry; then
    printf '\n== [%d/%d] %s — %s\n' "$i" "$total" "$step" "$(step_title "$step" "$MODE")"
    bash "$LIB/steps/${script[0]}" "${script[@]:1}" || say "    !! 该步的计划打印失败（rc=$?）"
    continue
  fi
  log=$L/steps/$(printf '%02d' "$i")-$step.log
  begun=$(utc)
  read -r limit_t limit_s <<< "$(step_limits "$step")"
  printf '[%d/%d] %-18s %s … ' "$i" "$total" "$step" "$(step_title "$step" "$MODE")"
  # Every step under the watchdog (run_watched): more than limit_t seconds of work or limit_s seconds without progress
  # stops it with 124/125 and the reason, instead of a run that hangs unattended.
  : > "$log"
  if [[ $MODE == site && $step != stage ]]; then   # nothing but site/ files may reach rehearse or the VM
    site_only_guard "$W/channel" >> "$log" 2>&1 &&
      run_watched "$log" "$limit_t" "$limit_s" bash "$LIB/steps/${script[0]}" "${script[@]:1}"
  else
    run_watched "$log" "$limit_t" "$limit_s" bash "$LIB/steps/${script[0]}" "${script[@]:1}"
  fi
  rc=$?
  steps_record "$W/steps.tsv" "$step" "$rc" "$begun" "$(utc)" "$log"
  if (( rc != 0 )) && (( KEEP_GOING )) && keep_going_step "$step" && ! dry; then
    say "失败 rc=$rc（--keep-going：记下，接着跑后面相连的检查）"
    [[ ! -f $log.watchdog ]] || say "看门狗：$(cat "$log.watchdog")（超时 ${limit_t} 秒、停滞 ${limit_s} 秒，lib/common.sh step_limits）"
    tail -n 15 "$log" | sed 's/^/    /'
    failed_checks+=("$step $rc $log")
    [[ $step != "$UNTIL" ]] || keep_going_stop
    continue
  fi
  if (( rc != 0 )); then
    say "失败 rc=$rc"
    [[ ! -f $log.watchdog ]] || say "看门狗：$(cat "$log.watchdog")（超时 ${limit_t} 秒、停滞 ${limit_s} 秒，lib/common.sh step_limits）"
    say "日志：$log"
    tail -n 15 "$log" | sed 's/^/    /'
    if (( REHEARSAL )); then say "演练不续跑：修好后从头再跑（--rehearsal）"; exit "$rc"; fi
    if [[ $MODE == site ]]; then site_handoff "失败于 $step，rc=$rc"
    elif [[ $MODE == dev-publish ]]; then :
    else bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true; fi
    [[ $MODE == dev-publish ]] || say "handoff（未完成）：$W/handoff.md"
    say "$(resume_hint "$step")"
    exit "$rc"
  fi
  say 'ok'
  if [[ $MODE == site && $step == stage && -f $W/channel/noop ]]; then
    site_handoff '主页无变化，没有发布'
    say "主页与线上相同，不发布。handoff：$W/handoff.md"
    exit 0
  fi
  if [[ $MODE == site && $step == "$UNTIL" ]]; then
    site_handoff "停在 $step"
    say "按 --until 停在 $step 之后。继续：$KIT/dev-release.sh site --resume ${PLAN[i]:-<无>}"
    exit 0
  fi
  if [[ $step == "$UNTIL" ]] && (( REHEARSAL )); then
    say "按 --until 停在 $step 之后（演练）"
    exit 0
  fi
  if [[ $step == "$UNTIL" ]]; then
    if [[ $MODE != dev-publish ]]; then
      bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true
      say "handoff（未完成，停在 $step）：$W/handoff.md"
    fi
    say "按 --until 停在 $step 之后。继续：$KIT/dev-release.sh $MODE --version $VERSION --resume ${PLAN[i]:-<无>}"
    exit 0
  fi
done
(( ${#failed_checks[@]} == 0 )) || keep_going_stop
if [[ $MODE == site ]] && ! dry; then site_handoff '已发布'; fi
if (( REHEARSAL )); then dry || say '演练完成：到 rehearse 的每一步都通过，Docker 已回到基线'
elif [[ $MODE == dev-publish ]]; then dry || say "完成：$VERSION 已发布到频道 dev（无 handoff）。"
else dry || say "完成。handoff：$W/handoff.md"; fi
