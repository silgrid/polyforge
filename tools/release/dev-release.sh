#!/usr/bin/env bash
# dev-release.sh: one Polyforge dev release, always the same steps in the same order (README.md): the distribution
# channel (DL_ORIGIN of the release config, --channel) and, until it is frozen, the old-format double to /bundle/dev2. Each step is lib/steps/<step>.sh, run with this run's context in its environment, its output in
# L/steps/<NN>-<step>.log and its exit code in W/steps.tsv; a failed run continues with --resume <step>.
#
# Usage: dev-release.sh bundle|app|image|full --version 0.3.0-dev.N --channel dev [--pf-artifact DIR | --pf-from-git REF]
#                       [--security] [--resume STEP] [--until STEP] [--keep-going] [--dry-run]
#        dev-release.sh site --channel dev [--resume STEP] [--until STEP] [--dry-run]
#   bundle  frequent: page, host service, launcher or pf changed: core verification, signed Bundles (arm64, amd64),
#           smoked against the images hosts run (old-format path, the M image, the last seedless image), the channel
#           (and /bundle/dev2 while not frozen). Never ships a client app or an APK.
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
#   --pf-artifact DIR   reuse a pf artifact (DIR/SHA256SUMS, DIR/<arch>/pf, skills, workflows, BUILD-INFO), sha checked
#   --pf-from-git REF   build pf from REF of PF_REPO (make dev-build, stamped v<version>)
#                       neither: the last release's pf artifact, its sha checked against the recorded one
#   --resume STEP       continue the newest run of this version from STEP (every earlier step must have ended 0)
#   --until STEP        stop after STEP (e.g. rehearse: everything built, checked and rehearsed, nothing published;
#                       the owner approves, then --resume publish-legacy)
#   --keep-going        a failed smoke (keep_going_step: migrate-e2e, smoke-*, ssh-e2e, drill, android-smoke) is
#                       recorded and the following smokes still run; the run stops before the next other step with
#                       every failure listed; the smokes themselves report all their failed checks (SMOKE_KEEP_GOING=1)
#   --dry-run           print every step's commands and arguments; nothing runs, nothing is written
#   --security          the envelopes this run signs say security: true (the host's image check offers the update)
# Env: RUN_DIR (with --resume: that run instead of the newest), PF_RELEASE_CONFIG (the release config, lib/config.sh;
#      default ~/.config/polyforge-release/release.env), overrides PF_REPO, RELEASE_STATE_DIR.
# Context variables are consumed by name (env_write, export of CONTEXT_VARS), not read here.
# shellcheck disable=SC2034
set -uo pipefail
# shellcheck source=lib/common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/lib/common.sh"

usage() {
  sed -n '6,34p' "$KIT/dev-release.sh" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
[[ $- != *x* ]] || die '不要在 xtrace（bash -x）下运行：签名命令行不得进日志'

MODE=${1:-}
[[ $MODE == bundle || $MODE == app || $MODE == image || $MODE == full || $MODE == site ]] || usage
shift
VERSION='' PF_KIND=last PF_ARG='' RESUME='' UNTIL='' DRY=0 pf_given=0 cli_channel='' SECURITY=false KEEP_GOING=0
while (( $# )); do
  case $1 in
    --version) VERSION=${2:-}; shift 2 ;;
    --pf-artifact) (( pf_given++ == 0 )) || die '--pf-artifact 与 --pf-from-git 只能给一个'
                   PF_KIND=artifact PF_ARG=${2:-}; shift 2 ;;
    --pf-from-git) (( pf_given++ == 0 )) || die '--pf-artifact 与 --pf-from-git 只能给一个'
                   PF_KIND=git PF_ARG=${2:-}; shift 2 ;;
    --resume) RESUME=${2:-}; shift 2 ;;
    --until) UNTIL=${2:-}; shift 2 ;;
    --channel) cli_channel=${2:-}; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --security) SECURITY=true; shift ;;
    --keep-going) KEEP_GOING=1; shift ;;
    -h|--help) usage ;;
    *) die "未知参数：$1" ;;
  esac
done
if [[ $MODE == site ]]; then   # the run is named after the live index; site files carry no version
  (( pf_given == 0 )) || die 'site 不用 pf 输入'
  [[ -n $RESUME || $cli_channel == dev || $cli_channel == test ]] || die "--channel 必须给出（dev；得到 '${cli_channel}'）"
  live=$(live_index_version "$MIRROR/root" "${cli_channel:-dev}") || die '读不到镜像目录里线上 index 的版本'
  [[ -z $VERSION || $VERSION == "$live" ]] || die "site 的 --version 只能是线上 index 的版本 $live（得到 $VERSION）"
  VERSION=$live
  [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "线上 index 的版本不合规：$VERSION"
else
  version_in_line "$VERSION" || die "--version 必须是 $LINE-dev.N（得到 '${VERSION}'）"
fi
[[ $PF_KIND != artifact ]] || { [[ -d $PF_ARG ]] || die "--pf-artifact 目录不存在：$PF_ARG"; PF_ARG=$(cd -- "$PF_ARG" && pwd -P); }
[[ $PF_KIND != git || -n $PF_ARG ]] || die '--pf-from-git 需要一个 git ref'
TAG=$(version_tag "$VERSION")
v=${VERSION//./-}
[[ $MODE != site ]] || TAG=site-${v,,}   # site runs: <UTC>-286-site-0-3-0-dev-26-<hex>, never found by bundle/full --resume
PFX=pf286-$TAG-
read -r -a PLAN <<< "$(plan_for "$MODE")"
if [[ -n $UNTIL && " ${PLAN[*]} " != *" $UNTIL "* ]]; then die "--until $UNTIL 不在 $MODE 计划里：${PLAN[*]}"; fi
if ! dry; then   # one release at a time, taken before anything is created
  exec 9> "$RUN_LOCK"
  flock -n 9 || die "另一次发布正在运行（$RUN_LOCK）"
fi

if [[ -n $RESUME ]]; then
  W=${RUN_DIR:-$(find_run "$SESSIONS" "$TAG")} || true
  [[ -n ${W:-} && -f $W/release.env ]] || die "找不到 $VERSION 的运行目录（$SESSIONS/*-286-$TAG-????），可用 RUN_DIR 指定"
  cli_mode=$MODE cli_version=$VERSION cli_pf_kind=$PF_KIND cli_pf_arg=$PF_ARG
  env_load "$W/release.env"
  [[ $MODE == "$cli_mode" && $VERSION == "$cli_version" ]] || die "运行目录 $W 是 $MODE $VERSION，与命令行不符"
  [[ -z $cli_channel || $cli_channel == "$DIST_CHANNEL" ]] || die "续跑沿用该运行的频道 $DIST_CHANNEL，不能换成 $cli_channel"
  (( pf_given == 0 )) || [[ $cli_pf_kind == "$PF_KIND" && $cli_pf_arg == "$PF_ARG" ]] ||
    die "续跑沿用该运行的 pf 输入（$PF_KIND ${PF_ARG}），不能换"
  resume_check "$W/steps.tsv" "$RESUME" "${PLAN[@]}" || exit 1
  start=$RESUME
else
  [[ $cli_channel == dev || ( $MODE == site && $cli_channel == test ) ]] || die "--channel 必须给出（dev；得到 '${cli_channel}'）"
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
  if ! dry; then
    mkdir -p "$W" "$L/steps" || die "建不了 $W 或 $L"
    env_write "$W/release.env" "${CONTEXT_VARS[@]}"
    printf '# step\trc\tstarted\tended\tlog\n' > "$W/steps.tsv"
  fi
  start=${PLAN[0]}
fi
DIST_KEY_NAME=$DIST_CHANNEL
SMOKE_KEEP_GOING=$KEEP_GOING   # this invocation's choice (not the run's: a resume passes --keep-going again)
export DRY DIST_KEY_NAME SMOKE_KEEP_GOING "${CONTEXT_VARS[@]}"

if [[ $MODE == site ]]; then
  say "Polyforge 只发主页：频道 $DIST_CHANNEL（线上 index $VERSION）→ $SITE_ORIGIN（不签名、不读私钥、不动信封和 index）"
else
  say "Polyforge 开发版发布：$MODE $VERSION → 频道 $DIST_CHANNEL（$DL_ORIGIN）$( [[ -n $DEV2_FROZEN ]] || printf '，老格式双发 /bundle/%s' "$CHANNEL")"
fi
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
    printf '| 项 | 值 |\n|---|---|\n| 频道 | %s（线上 index %s） |\n| run | %s |\n| W | %s |\n| L | %s |\n| 快照（发布前的 VM） | %s |\n\n' \
      "$DIST_CHANNEL" "$VERSION" "$run" "$W" "$L" "$snap"
    if [[ -f $cw/plan.json ]]; then
      printf '## 主页文件\n\n'
      jq -r '.site as $s | (.pointers | to_entries[] | "- 上传 `\(.key)` \(.value)"), ($s.unchanged[] | "- 未变 `site/\(.)`"),
        ($s.liveOnly[] | "- 只在线上（保留）`site/\(.)`")' "$cw/plan.json"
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
pfc_at "$MIRROR/root" revert @CH@ --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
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
  if [[ $step == "$UNTIL" ]]; then
    bash "$LIB/steps/handoff.sh" --partial > "$L/steps/handoff-partial.log" 2>&1 || true
    say "handoff（未完成，停在 $step）：$W/handoff.md"
    say "按 --until 停在 $step 之后。继续：$KIT/dev-release.sh $MODE --version $VERSION --resume ${PLAN[i]:-<无>}"
    exit 0
  fi
done
(( ${#failed_checks[@]} == 0 )) || keep_going_stop
if [[ $MODE == site ]] && ! dry; then site_handoff '已发布'; fi
dry || say "完成。handoff：$W/handoff.md"
