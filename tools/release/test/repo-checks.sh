#!/usr/bin/env bash
# repo-checks.sh: the kit's self-tests that only read the repository's files, which a change outside the kit turns red
# too. They need no release config and start no build, so a work item whose paths reach them runs this script before
# its merge (.polyforge/verify-scope.conf); run-tests.sh runs it among its cases and sources it for its functions.
# Prints a line per check; exit 1 when one fails.
REPO_CHECKS_KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
REPO_CHECKS_REPO=$(cd -- "$REPO_CHECKS_KIT/../.." && pwd -P)

# The kit lives in the monorepo: no private key path, VM host or account, mirror, origin or local path of this
# machine; they come from the release config (lib/config.sh). plan-repo §9 P2, every file (docs too, which use
# placeholders): no root-home, workspace or ssh key path. Synthetic values exercise the fixed-string check below.
p2_hits() {   # p2_hits KIT VALUE...: the P2 grep over KIT, the release config's values as fixed strings
  local kit=$1 v values=()
  shift
  for v; do v=${v%%/*}; v=${v%%:*}; [[ -z $v ]] || values+=(-e "$v"); done
  (cd "$kit" && grep -rnIE '/roo[t]/|osp-w[s]|\.ss[h]/' --exclude-dir=state --exclude-dir=__pycache__ .
   (( ! ${#values[@]} )) || grep -rnIF "${values[@]}" --exclude-dir=state --exclude-dir=__pycache__ .)
}
verify_inputs_table() (   # verify_inputs_table: "<check>\t<glob>" of every check of verify-items.sh
  . "$REPO_CHECKS_KIT/lib/verify-items.sh"
  for n in "${VERIFY_ITEMS[@]}"; do verify_inputs "$n" | sed "s|^|$n\t|"; done
)
# The repository's release_check= lines (a work item's light verification runs one when its paths change): each names one
# of verify's checks run by lib/run-check.sh, every path it lists is an input of that check (what L1 ran for a path is what
# the release reuses or reruns for it), or it is the kit's own self-test.
rc_drift() (   # rc_drift CONF: the release_check lines of CONF that drift from verify's checks (nothing: none)
  . "$REPO_CHECKS_KIT/lib/verify-items.sh"
  while IFS="|" read -r name globs cmd; do
    name=${name#release_check=}
    if [[ $name == release-selftest ]]; then [[ $cmd == "bash tools/release/test/run-tests.sh" ]] || echo "$name: $cmd"; continue; fi
    [[ " ${VERIFY_ITEMS[*]} " == *" $name "* ]] || { echo "$name: not a check of verify"; continue; }
    [[ $cmd == "bash tools/release/lib/run-check.sh $name" ]] || echo "$name: $cmd"
    IFS=, read -r -a gs <<< "$globs"
    for g in "${gs[@]}"; do [[ " $(verify_hits "${g//\*/x}") " == *" $name "* ]] || echo "$name: $g is not one of its inputs"; done
  done < <(grep "^release_check=" "$1")
)
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0

set -uo pipefail
bad=0
check() {   # check NAME CMD...: CMD succeeds and prints nothing but its report
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then echo "ok   $name"; else bad=1; printf 'FAIL %s\n%s\n' "$name" "$out"; fi
}
nothing() { local out; out=$("$@"); [[ -z $out ]] || { printf '%s\n' "$out"; return 1; }; }

check 'P2：kit 里（文档也算）没有本机路径、ssh 密钥路径' nothing p2_hits "$REPO_CHECKS_KIT"
# The VM helpers are installed byte for byte (the VM, the mirror and the rehearsal run the same file): their comments
# name neither the publishing account nor the hosts, which the release config gives (lib/config.sh).
vm_names() { grep -nE "pfpub|silgrid|polyforge\.[a-z]" "$REPO_CHECKS_KIT/vm/files/pf-channel" "$REPO_CHECKS_KIT/vm/files/pf-channel-ssh"; }
check 'VM 的 pf-channel、pf-channel-ssh 注释里没有发布账号名与域名（中性占位）' nothing vm_names
check '产品版本规则：生成产物与规则源逐字节一致' node "$REPO_CHECKS_KIT/gen-release-order.mjs" --check
# The guard: every existing path a check's tests name by a relative path (followed through the apps/ modules they reach)
# is one of its inputs (inputs-reach.mjs; it reads the globs verify_inputs prints).
reach() { node "$REPO_CHECKS_KIT/test/inputs-reach.mjs" "$REPO_CHECKS_REPO" <(verify_inputs_table); }
check 'verify-items：各项测试经相对路径读到的文件都是该项的输入（inputs-reach.mjs）' reach
# tools/test-station.sh (npm run test:station: the gates' G8, CI) runs the station-side checks by the same commands
station_drift() {   # each suite's "name<TAB>wrapper<TAB>command" (wrapper: what precedes its bash -c, "${netns[@]}" or nothing)
  local suites checks
  suites=$(sed -n "s/^ *suite \([a-z-]*\) \(.*\)bash -c '\(.*\)'\$/\1\t\2\t\3/p" "$REPO_CHECKS_REPO/tools/test-station.sh")
  checks=$(sed -n "s/^ *sub \(bundle\|segfetch\|site\)-test \"\$apps\" \(.*\)bash -c '\(.*\)' ;;\$/\1\t\2\t\3/p" "$REPO_CHECKS_KIT/lib/verify-items.sh")
  [[ $(wc -l <<< "$suites") == 3 ]] && diff <(echo "$suites") <(echo "$checks")
}
check 'test-station.sh：三段的命令（含是否经 netns）与 verify-items.sh 的 station 三项逐字相同' station_drift
conf=$REPO_CHECKS_REPO/.polyforge/verify-scope.conf
check 'release_check：仓库的每一条都对得上 verify 的一项（名字、命令、路径都是它的输入）或发布工具自测' nothing rc_drift "$conf"
release_checks() { diff <(printf '%s\n' test-desktop release-selftest) <(sed -n "s/^release_check=\([^|]*\)|.*/\1/p" "$conf"); }
check 'release_check：仓库声明了桌面冒烟、发布工具自测' release_checks
exit "$bad"
