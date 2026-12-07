#!/usr/bin/env bash
# polyforge's release rehearsal, the procedure .polyforge/rehearsal.json names: the release kit's full run through
# rehearse on the test channel (tools/release/dev-release.sh full --rehearsal: a throwaway key, the release's private
# key never read, the VM never asked), on one commit of the mainline, in a throwaway worktree of this clone.
#
# Usage: bash .polyforge/rehearse.sh [--commit SHA] [--out FILE] [--version V] [--rerun CHECK,...]
#   --commit   the commit to rehearse (default: PF_REHEARSAL_COMMIT, else HEAD)
#   --out      also write the result JSON here (default: PF_REHEARSAL_OUT; the result always goes to stdout last)
#   --version  the version the rehearsal signs (default: the one after the kit's last release, rehearsal_version)
#   --rerun    only these checks again (a kit step, or verify:<item>): the run stops after the last of them
# Exit 0 green, 1 red (a check failed on the commit), 2 error (the commit could not be judged: usage, a missing
# commit, the release environment, the release lock, or Docker not back to its baseline).
#
# A release appends the upgrade-note fragments before its freeze, which refuses a commit with fragments waiting; the
# rehearsal does the same in its worktree and commits the result there (never pushed): the result names both the
# mainline commit and that one. The kit's run directory keeps its logs and step table; its build outputs are deleted,
# and rehearsal runs older than 14 days go.
#
# Result: {"schema": "pf-rehearsal-result/1", "commit", "assembled_commit", "version", "status": "green|red|error",
#   "checks": [{"name", "status": "pass|fail|not-run", "log"}], "run_dir", "log_dir", "started", "ended", "reason"}.
set -uo pipefail
umask 022

commit=${PF_REHEARSAL_COMMIT:-} out=${PF_REHEARSAL_OUT:-} version='' rerun=''
usage() { sed -n '6,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
while (( $# )); do
  case $1 in
    --commit) commit=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    --version) version=${2:-}; shift 2 ;;
    --rerun) rerun=${2:-}; shift 2 ;;
    -h|--help) usage ;;
    *) echo "rehearse.sh: 未知参数 $1" >&2; usage ;;
  esac
done
repo=$(git -C "$(dirname -- "$0")" rev-parse --show-toplevel) || exit 2
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
reason=''
result() {   # result STATUS [CHECKS_JSON RUN_DIR LOG_DIR ASSEMBLED]: print (and --out) the result, exit with its code
  local status=$1 checks=${2:-[]} json
  json=$(jq -n --arg c "${commit_sha:-$commit}" --arg a "${5:-}" --arg v "$version" --arg s "$status" --argjson k "$checks" \
    --arg w "${3:-}" --arg l "${4:-}" --arg b "$started" --arg e "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg r "$reason" \
    '{schema: "pf-rehearsal-result/1", commit: $c, assembled_commit: $a, version: $v, status: $s, checks: $k,
      run_dir: $w, log_dir: $l, started: $b, ended: $e, reason: $r}')
  [[ -z $out ]] || printf '%s\n' "$json" > "$out"
  printf '%s\n' "$json"
  case $status in green) exit 0 ;; red) exit 1 ;; *) exit 2 ;; esac
}
fail() { reason=$1; echo "rehearse.sh: $1" >&2; result error; }

commit_sha=$(git -C "$repo" rev-parse --verify --quiet "${commit:-HEAD}^{commit}") || fail "读不到提交 ${commit:-HEAD}"
work=$(mktemp -d "${PF_REHEARSAL_WORK:-${TMPDIR:-/tmp}}/pf-rehearsal-XXXXXX") || fail '建不了临时目录'
src=$work/src
cleanup() {
  git -C "$repo" worktree remove --force "$src" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
git -C "$repo" worktree add --detach --quiet "$src" "$commit_sha" || fail "检出不了 $commit_sha"
if [[ -f $src/.polyforge/fragments.conf ]]; then
  (cd "$src" && GOWORK=off go run ./tools/fragments assemble) > "$work/fragments.log" 2>&1 ||
    fail "拼接升级说明片段失败：$(tail -n 3 "$work/fragments.log")"
fi
if [[ -n $(git -C "$src" status --porcelain) ]]; then
  git -C "$src" add -A &&
    git -C "$src" -c core.hooksPath=/dev/null -c user.name='polyforge rehearsal' -c user.email='rehearsal@localhost' \
      commit --quiet -m 'Assemble the upgrade-note fragments for a release rehearsal' || fail '提交拼接结果失败'
fi
assembled=$(git -C "$src" rev-parse HEAD)
kit=$src/tools/release

# The kit's own helpers (they read the release config: this runs on the host that holds the release environment).
# shellcheck disable=SC2016  # expanded by bash -c
kit_sh() { bash -c '. "$1/lib/common.sh" || exit 1; code=$2; shift 2; eval "$code"' _ "$kit" "$@"; }   # kit_sh CODE [ARG...]
if [[ -z $version ]]; then
  # shellcheck disable=SC2016  # expanded by kit_sh's bash
  version=$(kit_sh 'env_load "$STATE_DIR/last-release.env" && rehearsal_version "$LAST_VERSION"') ||
    fail '算不出演练版本（发布状态里没有上一次发布）：用 --version 指定'
fi
plan=$(kit_sh "rehearsal_plan full") || fail '读不到演练计划'
read -r -a plan <<< "$plan"
until_step=''
if [[ -n $rerun ]]; then
  IFS=, read -r -a wanted <<< "$rerun"
  for c in "${wanted[@]}"; do
    s=${c%%:*}
    [[ " ${plan[*]} " == *" $s "* ]] || fail "--rerun：$c 不是演练的检查（${plan[*]}，或 verify:<子项>）"
  done
  for s in "${plan[@]}"; do
    for c in "${wanted[@]}"; do [[ ${c%%:*} != "$s" ]] || until_step=$s; done
  done
fi
# A rehearsal killed earlier leaves its host images, and preflight refuses an existing tag of the version.
# shellcheck disable=SC2016  # expanded by kit_sh's bash
kit_sh 'TAG=rh-$(version_tag "$1"); for a in "${ARCHES[@]}"; do docker image rm "$(host_tag "$a")" > /dev/null 2>&1 || true; done' "$version"

(cd "$src" && RELEASE_RUN_LOCK_WAIT=${PF_REHEARSAL_LOCK_WAIT:-7200} bash tools/release/dev-release.sh full --rehearsal \
  --version "$version" --commit "$assembled" --keep-going ${until_step:+--until "$until_step"}) > "$work/kit.out" 2>&1
kit_rc=$?
cat "$work/kit.out" >&2
w=$(sed -n 's/^W=//p' "$work/kit.out" | head -n 1)
l=$(sed -n 's/^L=//p' "$work/kit.out" | head -n 1)
if [[ -z $w || ! -f $w/steps.tsv ]]; then
  reason=$(grep -m 1 '^错误：' "$work/kit.out" || echo "发布工具没有建运行目录（rc $kit_rc）")
  result error
fi
[[ -z $l || ! -d $l ]] || cp "$work/kit.out" "$l/rehearse-kit.out"

# Each step's last result (steps.tsv), verify's items (exit-codes.tsv: a name's last line counts).
checks=()
last_rc() { awk -F '\t' -v s="$2" '$1 == s { rc = $2; log_ = $5 } END { if (rc != "") print rc "\t" log_ }' "$1"; }
add() { checks+=("$(jq -cn --arg n "$1" --arg s "$2" --arg l "$3" '{name: $n, status: $s, log: $l}')"); }
for s in "${plan[@]}"; do
  read -r rc log <<< "$(last_rc "$w/steps.tsv" "$s")"
  if [[ -z ${rc:-} ]]; then add "$s" not-run ''; elif [[ $rc == 0 ]]; then add "$s" pass "$log"; else add "$s" fail "$log"; fi
  if [[ $s == verify && -f $l/verify/exit-codes.tsv ]]; then
    while IFS=$'\t' read -r name vrc _ _ vlog _; do
      [[ -n $name && $name != \#* ]] || continue
      add "verify:$name" "$([[ $vrc == 0 ]] && echo pass || echo fail)" "$vlog"
    done < <(awk -F '\t' '!/^#/ && NF >= 2 { last[$1] = $0; order[$1] = NR } END { for (n in last) print order[n] "\t" last[n] }' \
      "$l/verify/exit-codes.tsv" | LC_ALL=C sort -n | cut -f 2-)
  fi
  [[ $s != "$until_step" ]] || break
done
all=$(printf '%s\n' "${checks[@]}" | jq -sc '.')
if [[ -n $rerun ]]; then
  all=$(jq -c --arg w "$rerun" '($w | split(",")) as $k | [.[] | select(.name as $n | $k | index($n))]' <<< "$all")
fi

# Build outputs go; the step table, run context, frozen commit and gate report stay with the logs. Old rehearsals go.
find "$w" -mindepth 1 -maxdepth 1 ! -name steps.tsv ! -name release.env ! -name source-commit.txt ! -name gates \
  -exec rm -rf {} + 2> /dev/null
for d in "$(dirname -- "$w")" "$(dirname -- "${l:-$w}")"; do
  find "$d" -mindepth 1 -maxdepth 1 -type d -name '*-286-rh-*' -mtime +14 -exec rm -rf {} + 2> /dev/null
done

# Green: every check of the plan (or of --rerun) passed. Red: a check failed. Error: a check that judges the environment
# (preflight, baseline, docker-restore) failed, or one asked for never ran.
if [[ $(jq '[.[] | select(.status == "fail")] | length' <<< "$all") == 0 ]]; then
  if [[ $kit_rc == 0 && $(jq '[.[] | select(.status == "not-run")] | length' <<< "$all") == 0 ]]; then result green "$all" "$w" "$l" "$assembled"; fi
  reason="发布工具退出 $kit_rc，有检查没有跑到"
  result error "$all" "$w" "$l" "$assembled"
fi
if jq -e '[.[] | select(.status == "fail" and (.name == "preflight" or .name == "baseline" or .name == "docker-restore"))] | length > 0' <<< "$all" > /dev/null; then
  reason='环境检查失败（preflight、baseline 或 docker-restore）'
  result error "$all" "$w" "$l" "$assembled"
fi
result red "$all" "$w" "$l" "$assembled"
