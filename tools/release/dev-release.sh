#!/usr/bin/env bash
# dev-release.sh: one Polyforge dev release, always the same steps in the same order (README.md): the distribution
# channel (DL_ORIGIN of the release config, --channel). The old /bundle/dev and /bundle/dev2 channel is retired: no
# step reads or checks it (polyforge#337).
# A release ships one commit: the HEAD of the checkout this kit lives in, run in a clean, detached release worktree
# (README: 发布 worktree); source, pf and page all come from it. Each step is lib/steps/<step>.sh, run with this run's
# context in its environment, its output in L/steps/<NN>-<step>.log and its exit code in W/steps.tsv; a failed run
# continues with --resume <step>.
#
# Usage: dev-release.sh bundle|app|image|full --version 0.3.0-dev.N|0.3.0-rc.N --channel dev [--commit SHA] [--security]
#                       [--resume STEP [--only CHECK,...]] [--until STEP] [--keep-going] [--dry-run]
#        dev-release.sh full --rehearsal --version 0.3.0-dev.N|0.3.0-rc.N [--commit SHA] [--until STEP] [--keep-going]
#                       [--dry-run]
#        dev-release.sh site --channel dev [--commit SHA] [--resume STEP] [--until STEP] [--dry-run]
#        dev-release.sh bundle --channel dev --version 0.3.0-rc.N.dev.M --dry-run [--commit SHA] (local identification only)
#   bundle  frequent: page, host service, launcher or pf changed: core verification, signed Bundles (arm64, amd64),
#           smoked against the images hosts run (the M image, the last seedless image), the channel. Never ships a
#           client app or an APK.
#   app     the Mac app or the Android app changed: the Mac package on the last image release's image, the pinned APK,
#           their gates (mac checks, android-smoke, knob-audit), the channel.
#   image   rare (base level, stage 0, security): B, both seedless host images, Caddy, the installer, the Mac package,
#           the local smokes and the arm64 drill; the Bundle is packaged only as the smokes' input.
#   full    image + bundle + app in one run (dev.27).
#   site    only the home page (V/site) changed: build it from the channel's live signed envelopes, diff against the
#           live page, upload only the changed site/ files, rehearse, publish-vm. Never signs or reads the private key,
#           never touches envelopes or the index; --version is the live index's (optional; read from the mirror).
#           --dry-run prints the diff. Nothing changed: stops after stage.
#   --channel CH        the distribution channel to publish (dev; no default)
#   --commit SHA        the commit this release must be: HEAD must be it (preflight, freeze); default: whatever HEAD is
#   --resume STEP       continue the newest run of this version from STEP (every earlier step must have ended 0); past
#                       the freeze HEAD must still be the frozen commit, or differ from it only in tools/release/**
#   --only CHECK,...    with --resume verify: run only these verify checks again (VERIFY_ITEMS, build-web), keep this
#                       run's last result of every other one; verify passes when all are 0
#   --until STEP        stop after STEP (e.g. rehearse: everything built, checked and rehearsed, nothing published;
#                       the owner approves, then --resume publish-vm)
#   --keep-going        a failed smoke (keep_going_step: migrate-e2e, smoke-*, ssh-e2e, drill, android-smoke) is
#                       recorded and the following smokes still run; the run stops before the next other step with
#                       every failure listed; the smokes themselves report all their failed checks (SMOKE_KEEP_GOING=1)
#   --dry-run           print every step's commands and arguments; nothing runs, nothing is written
#   --security          the envelopes this run signs say security: true (the host's image check offers the update)
#   --rehearsal         full only: every step through rehearse on the test channel, signed with a key made for this run
#                       (the release's private key is never read), the VM never asked; then Docker back to the baseline
#                       and the logs scanned, the throwaway key deleted whatever the outcome. Release state and
#                       artifacts are read through copies; no handoff. Runs are named <UTC>-286-rh-<tag>-<hex>, apart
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
# L 0700 (below), the release state and the secret scan's cache 0700 (handoff.sh, seed-state.sh, gates.sh).
# shellcheck source=lib/env-settings.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/env-settings.sh"
KIT=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
REPO=$(cd -- "$KIT/../.." && pwd -P)
# shellcheck source=lib/entry.sh
. "$KIT/lib/entry.sh"

usage() {
  sed -n '9,48p' "$KIT/dev-release.sh" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
[[ $- != *x* ]] || die '不要在 xtrace（bash -x）下运行：签名命令行不得进日志'

MODE=${1:-}
[[ $MODE == bundle || $MODE == app || $MODE == image || $MODE == full || $MODE == site ]] || usage
shift
VERSION='' RESUME='' UNTIL='' DRY=0 cli_channel='' SECURITY=false KEEP_GOING=0 cli_commit='' VERIFY_ONLY='' REHEARSAL=0
declare -A seen_value=()
while (( $# )); do
  case $1 in
    --version|--commit|--only|--resume|--until|--channel)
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
if has_development_suffix "$VERSION"; then
  if ! anchor=$(development_anchor "$VERSION") || [[ $anchor != "$LINE"-rc.* ]]; then
    die "--version 不是本发布线的开发候选：$VERSION（应为 $LINE-rc.N.dev.M）"
  fi
  if [[ $MODE != bundle || $cli_channel != dev || $DRY != 1 || $REHEARSAL != 0 || $KEEP_GOING != 0 ||
        $SECURITY != false || -n $RESUME || -n $UNTIL || -n $VERIFY_ONLY ]]; then
    die '开发候选尚未接通分发；仅接受 bundle --channel dev --version 0.3.0-rc.N.dev.M --dry-run [--commit SHA]'
  fi
  if [[ -n $cli_commit ]]; then
    head=$(release_head) || exit 1
    verify_release_commit "$cli_commit" "$head" > /dev/null || exit 1
    printf '提交：%s（= --commit）\n' "$head"
  fi
  printf '开发候选：Bundle %s（dev，dry-run）；尚未接通分发，不执行发布步骤。\n' "$VERSION"
  exit 0
fi

# shellcheck source=lib/common.sh
. "$KIT/lib/common.sh"
if (( REHEARSAL )); then
  [[ $MODE == full ]] || die '--rehearsal 只用于 full（演练整条发布流程）'
  [[ -z $RESUME ]] || die '演练不续跑：每次从头跑（去掉 --resume）'
  [[ -z $cli_channel || $cli_channel == test ]] || die "演练只发 test 频道（得到 --channel $cli_channel）"
  cli_channel='test'
fi
if [[ $MODE == site ]]; then   # the run is named after the live index; site files carry no version
  [[ -n $RESUME || $cli_channel == dev || $cli_channel == test ]] || die "--channel 必须给出（dev；得到 '${cli_channel}'）"
  live=$(live_index_version "$MIRROR_ROOT" "${cli_channel:-dev}") || die '读不到镜像目录里线上 index 的版本'
  [[ -z $VERSION || $VERSION == "$live" ]] || die "site 的 --version 只能是线上 index 的版本 $live（得到 $VERSION）"
  VERSION=$live
  block_legacy_development "$VERSION"
  [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "线上 index 的版本不合规：$VERSION"
else
  version_in_line "$VERSION" || die "--version 必须是 $LINE-dev.N 或 $LINE-rc.N（得到 '${VERSION}'）"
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
[[ $MODE != site ]] || TAG=site-${v,,}   # site runs: <UTC>-286-site-0-3-0-dev-26-<hex>, never found by bundle/full --resume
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
  cli_mode=$MODE cli_version=$VERSION cli_want=$WANT_COMMIT
  env_load "$W/release.env"
  [[ $MODE == "$cli_mode" && $VERSION == "$cli_version" ]] || die "运行目录 $W 是 $MODE $VERSION，与命令行不符"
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
  [[ $cli_channel == dev || ( $cli_channel == test && ( $MODE == site || $REHEARSAL == 1 ) ) ]] ||
    die "--channel 必须给出（dev；得到 '${cli_channel}'）"
  DIST_CHANNEL=$cli_channel
  name=$(new_run_name "$TAG")
  W=$SESSIONS/$name
  L=$RAW/$name
  CREATED=$(utc)
  PUBLISHED=$CREATED   # every signed payload of this run (package.mjs, stage.mjs) carries it: reruns sign the same bytes
  # The last release and the last full release, as recorded by their handoff step (README: 发布状态).
  if [[ $MODE != site ]]; then
    env_load "$STATE_DIR/last-release.env" || true
    env_load "$STATE_DIR/last-full.env" || true
  fi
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
DIST_KEY_NAME=$DIST_CHANNEL
SMOKE_KEEP_GOING=$KEEP_GOING   # this invocation's choice (not the run's: a resume passes --keep-going again)
# VERIFY_ONLY (--only) is this invocation's too: the verify step reruns only those checks.
export DRY DIST_KEY_NAME SMOKE_KEEP_GOING VERIFY_ONLY "${CONTEXT_VARS[@]}"

if [[ $MODE == site ]]; then
  say "Polyforge 只发主页：频道 $DIST_CHANNEL（线上 index $VERSION）→ $SITE_ORIGIN（不签名、不读私钥、不动信封和 index）"
elif (( REHEARSAL )); then
  say "Polyforge 发布演练：$MODE $VERSION → 频道 test（一次性密钥，不读发布私钥，不连 VM；到 rehearse 为止，之后 Docker 回到基线）"
else
  say "Polyforge 开发版发布：$MODE $VERSION → 频道 $DIST_CHANNEL（$DL_ORIGIN）"
fi
say "提交：$head$( [[ -z $WANT_COMMIT ]] || printf '（= --commit）')；$REPO"
say "W=$W"
say "L=$L"
dry && say '（dry-run：只打印命令和参数，不执行、不写任何文件）'
# site runs: W/handoff.md is this summary (handoff.sh is for releases and updates the release state; a page is not one).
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
keep_going_stop() {   # the checks that failed, all at once; the run stops here
  local f first=''
  say "--keep-going：${#failed_checks[@]} 个检查步骤失败，停在这里（后面的步骤没有运行）："
  for f in "${failed_checks[@]}"; do
    read -r s r l <<< "$f"
    [[ -n $first ]] || first=$s
    say "  - $s rc=$r 日志 $l"
  done
  if (( REHEARSAL )); then say "演练不续跑：修好后从头再跑（--rehearsal）"; exit 1; fi
  bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true
  say "handoff（未完成）：$W/handoff.md"
  say "修好后续跑：$KIT/dev-release.sh $MODE --version $VERSION --resume $first --keep-going"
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
    else bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true; fi
    say "handoff（未完成）：$W/handoff.md"
    say "修好后续跑：$KIT/dev-release.sh $MODE --version $VERSION --resume $step"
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
    bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true
    say "handoff（未完成，停在 $step）：$W/handoff.md"
    say "按 --until 停在 $step 之后。继续：$KIT/dev-release.sh $MODE --version $VERSION --resume ${PLAN[i]:-<无>}"
    exit 0
  fi
done
(( ${#failed_checks[@]} == 0 )) || keep_going_stop
if [[ $MODE == site ]] && ! dry; then site_handoff '已发布'; fi
if (( REHEARSAL )); then dry || say '演练完成：到 rehearse 的每一步都通过，Docker 已回到基线'
else dry || say "完成。handoff：$W/handoff.md"; fi
