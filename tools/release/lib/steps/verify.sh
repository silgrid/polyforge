#!/usr/bin/env bash
# verify: the core verification on the frozen commit, every release: the 14 checks of lib/verify-items.sh (common.sh
# VERIFY_ITEMS), then build:web (W/web, the page the Bundles carry). Each check runs under the heavy lock with its output
# in L/verify/<check>.log (never a pipe); all run, then the step fails if any exit code is not 0.
# L/verify/exit-codes.tsv: name, rc, began, ended, log, from (run, or the gate record reused); a name's last line counts.
# Which checks run:
#  - VERIFY_ONLY=a,b (dev-release.sh --resume verify --only a,b): only those again; every other check (build-web too)
#    keeps this run's last result on the same snapshot (L/verify/snapshot.txt); the step passes when all are 0;
#  - else, when the INTEG gate record of this commit (GATE_RECORDS/<commit>.txt, precheck.sh --gates) has this run's
#    fingerprint (common.sh gate_fingerprint: commit, root lockfile, Node, npm, Go, Playwright) and all 14 ended 0,
#    they are taken from it, not run again (L/verify/reused-from.txt; the handoff names it); any difference: all 14 run.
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
build_web() { sub build-web "$P/client" npm run build:web -- --outDir "$W/web" --emptyOutDir; }
last_rc() { awk -F '\t' -v s="$1" '$1 == s { rc = $2 } END { print rc }' "$codes" 2> /dev/null; }

if dry; then
  note "--resume verify --only a,b（VERIFY_ONLY）：只重跑列出的子项，其余沿用本次运行同一快照的上次结果"
  note "否则先查 INTEG 门禁记录 $GATE_RECORDS/<提交>.txt：指纹（提交、根锁文件、Node、npm、Go、Playwright）一致且 14 项全 0 则复用不跑；任何不符就 14 项全量"
  for name in "${VERIFY_ITEMS[@]}"; do verify_item "$name" "$W/source" "$W"; done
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
  record=$GATE_RECORDS/$commit.txt
  if why=$(gate_record_reusable "$record" "$(cat "$VERIFY_OUT/fingerprint.txt")"); then
    awk -F '\t' -v rec="$record" '$1 == "item" { printf "%s\t%s\t-\t-\t%s\t%s\n", $2, $3, $4, rec }' "$record" >> "$codes"
    printf '%s\n' "$record" > "$VERIFY_OUT/reused-from.txt"
    say "复用 INTEG 门禁记录 $record（记录于 $(sed -n 's/^recorded\t//p' "$record")）：指纹一致、14 项全 0，不重跑"
  else
    say "不复用门禁记录（$why），14 项全量跑"
    for name in "${VERIFY_ITEMS[@]}"; do verify_item "$name" "$W/source" "$W"; done
  fi
  build_web
fi
failed=()
for name in "${all[@]}"; do [[ $(last_rc "$name") == 0 ]] || failed+=("$name"); done
if (( ${#failed[@]} )); then
  die "核心验证有失败项：${failed[*]}（$codes）；修好后只重跑它们：--resume verify --only $(IFS=,; printf '%s' "${failed[*]}")"
fi
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
say "核心验证全部 0$( [[ -f $VERIFY_OUT/reused-from.txt ]] && printf '（14 项复用 %s）' "$(cat "$VERIFY_OUT/reused-from.txt")")"
