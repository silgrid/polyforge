#!/usr/bin/env bash
# verify: the core verification on the frozen commit, every release: the 14 checks of lib/verify-items.sh
# (VERIFY_ITEMS), then build:web (W/web, the page the Bundles carry). Each check runs under the heavy lock with its output
# in L/verify/<check>.log (never a pipe); all run, then the step fails if any exit code is not 0.
# L/verify/exit-codes.tsv: name, rc, began, ended, log, from (run, or the gate record reused); a name's last line counts.
# Which checks run:
#  - VERIFY_ONLY=a,b (dev-release.sh --resume verify --only a,b): only those again; every other check (build-web too)
#    keeps this run's last result on the same snapshot (L/verify/snapshot.txt) under the same toolchain and environment
#    (L/verify/fingerprint.txt; another umask, user, HOME, engine or tool path refuses --only); the step passes when
#    all are 0;
#  - else each check whose earlier result still holds is taken from a gate record (GATE_RECORDS/*.txt: the local
#    gate, tools/gate/gate.sh): same toolchain and environment (lib/toolchain-fingerprint.sh), exit code 0 there, and no file changed
#    since that record's commit is one of the check's inputs (lib/verify-items.sh verify_plan; L/verify/plan.tsv, its
#    「复用自 <提交>」 lines; L/verify/reused-from.txt "name commit record" per reused check, the handoff (provenance-ok: W/handoff.md is the kit's own artifact) names them);
#    the others run (lib/verify-items.sh verify_items_run: test-browser in a lane of its own beside the rest unless the
#    machine is loaded). A failed check, a changed input, another toolchain or a change that cannot be judged: it runs.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
# shellcheck source=../verify-items.sh
. "$LIB/verify-items.sh"
need_context

VERIFY_OUT=$L/verify
codes=$VERIFY_OUT/exit-codes.tsv
all=("${VERIFY_ITEMS[@]}" build-web)
run mkdir -p "$VERIFY_OUT"
build_web() { sub build-web "$P/desktop" npm run build:web -- --outDir "$W/web" --emptyOutDir; }
last_rc() { awk -F '\t' -v s="$1" '$1 == s { rc = $2 } END { print rc }' "$codes" 2> /dev/null; }

if dry; then
  note "--resume verify --only a,b（VERIFY_ONLY）：只重跑列出的子项，其余沿用本次运行同一快照的上次结果"
  note "否则按项复用门禁记录 $GATE_RECORDS/*.txt：工具链与环境指纹相同、该项在那次是 0、那次提交以来改动的文件都不是该项的输入（lib/verify-items.sh）；其余照跑"
  plan_commit=${WANT_COMMIT:-$(release_head 2> /dev/null)}
  if [[ -n $plan_commit ]]; then
    # dry run: the plan for the commit this run would freeze, the toolchain read from this checkout's install
    tmp=$(mktemp -d)
    verify_plan "$plan_commit" "$REPO" "$tmp/plan.tsv"
    note "按项复用（提交 ${plan_commit:0:12}；工具链取本 checkout 的安装，实跑取冻结快照的）："
    VERIFY_OUT=$tmp verify_plan_apply "$tmp/plan.tsv" > "$tmp/apply.txt"
    sed 's/^/    # /' "$tmp/apply.txt"
    to_run=("${VERIFY_TO_RUN[@]}")
    rm -rf "$tmp"
  else
    to_run=("${VERIFY_ITEMS[@]}")
  fi
  (( ${#to_run[@]} == 0 )) || verify_items_run "$W/source" "$W" "${to_run[@]}"
  build_web
  check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
  exit 0
fi

commit=$(source_commit) || die '没有冻结的提交'
snapshot="$commit $(cat "$W/source-fingerprint.txt" 2> /dev/null)"
if [[ -n ${VERIFY_ONLY:-} ]]; then
  IFS=, read -r -a only <<< "$VERIFY_ONLY"
  for name in "${only[@]}"; do [[ " ${all[*]} " == *" $name "* ]] || die "未知的子项 $name（可选：${all[*]}）"; done
  [[ -f $codes && $(cat "$VERIFY_OUT/snapshot.txt" 2> /dev/null) == "$snapshot" ]] ||
    die "--only 沿用本次运行同一快照的上次结果，但 $VERIFY_OUT 里没有（或快照已变）：去掉 --only 全量跑"
  now_fp=$(gate_fingerprint "$commit" "$W/source")
  [[ $now_fp == "$(cat "$VERIFY_OUT/fingerprint.txt" 2> /dev/null)" ]] ||
    die "--only 沿用本次运行的上次结果，但工具链或环境与那次不同（$(env_differs "$(cat "$VERIFY_OUT/fingerprint.txt" 2> /dev/null)" "$now_fp")）：去掉 --only 全量跑"
  for name in "${all[@]}"; do
    [[ " ${only[*]} " == *" $name "* || -n $(last_rc "$name") ]] || die "$name 在本次运行里还没有结果，不能沿用：把它也写进 --only"
  done
  say "只重跑 ${only[*]}；其余沿用本次运行的上次结果（$codes）"
  for name in "${only[@]}"; do
    if [[ $name == build-web ]]; then build_web; else verify_item "$name" "$W/source" "$W"; fi
  done
else
  : > "$codes"
  rm -f "$VERIFY_OUT/reused-from.txt"
  printf '%s\n' "$snapshot" > "$VERIFY_OUT/snapshot.txt"
  gate_fingerprint "$commit" "$W/source" > "$VERIFY_OUT/fingerprint.txt"
  verify_plan "$commit" "$W/source" "$VERIFY_OUT/plan.tsv"
  verify_plan_apply "$VERIFY_OUT/plan.tsv"
  awk -F '\t' '$2 == "reuse" { printf "%s\t%s\t%s\n", $1, $4, $3 }' "$VERIFY_OUT/plan.tsv" > "$VERIFY_OUT/reused-from.txt"
  [[ -s $VERIFY_OUT/reused-from.txt ]] || rm -f "$VERIFY_OUT/reused-from.txt"
  (( ${#VERIFY_TO_RUN[@]} == 0 )) || verify_items_run "$W/source" "$W" "${VERIFY_TO_RUN[@]}"
  build_web
fi
failed=()
for name in "${all[@]}"; do [[ $(last_rc "$name") == 0 ]] || failed+=("$name"); done
if (( ${#failed[@]} )); then
  die "核心验证有失败项：${failed[*]}（$codes）；修好后只重跑它们：--resume verify --only $(IFS=,; printf '%s' "${failed[*]}")"
fi
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
say "核心验证全部 0$( [[ -f $VERIFY_OUT/reused-from.txt ]] && awk -F '\t' '{ n[$2]++; names[$2] = names[$2] " " $1 }
  END { printf "（复用："; for (c in n) printf "%s%d 项自 %s（%s）", sep, n[c], substr(c, 1, 12), substr(names[c], 2); sep = "；"; printf "）" }' "$VERIFY_OUT/reused-from.txt")"
