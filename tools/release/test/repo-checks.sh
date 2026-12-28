#!/usr/bin/env bash
# repo-checks.sh: the kit's self-tests that only read the repository's files, which a change outside the kit turns red too. No release
# config, no build: a work item whose paths reach them runs this before its merge (.polyforge/verify-scope.conf). run-tests.sh runs it
# too and sources it for its functions.
REPO_CHECKS_KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
REPO_CHECKS_REPO=$(cd -- "$REPO_CHECKS_KIT/../.." && pwd -P)

# No private key path, VM host or account, mirror, origin or local path of this machine in the kit, docs included (they use
# placeholders): those come from the release config (lib/config.sh).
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
# Each release_check= line names one of verify's checks, run by lib/run-check.sh, and every path it lists is an input of that check, or
# it is the kit's own self-test.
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
# The VM helpers are installed byte for byte, so their comments name neither the publishing account nor the hosts.
vm_names() { grep -nE "pfpub|silgrid|polyforge\.[a-z]" "$REPO_CHECKS_KIT/vm/files/pf-channel" "$REPO_CHECKS_KIT/vm/files/pf-channel-ssh"; }
check 'VM 的 pf-channel、pf-channel-ssh 注释里没有发布账号名与域名（中性占位）' nothing vm_names
check '产品版本规则：生成产物与规则源逐字节一致' node "$REPO_CHECKS_KIT/gen-release-order.mjs" --check
# The guard of the inputs, on the globs verify_inputs prints.
reach() { node "$REPO_CHECKS_KIT/test/inputs-reach.mjs" "$REPO_CHECKS_REPO" <(verify_inputs_table); }
check 'verify-items：各项测试经相对路径读到的文件都是该项的输入（inputs-reach.mjs）' reach
conf=$REPO_CHECKS_REPO/.polyforge/verify-scope.conf
check 'release_check：仓库的每一条都对得上 verify 的一项（名字、命令、路径都是它的输入）或发布工具自测' nothing rc_drift "$conf"
release_checks() { diff <(printf '%s\n' test-desktop release-selftest) <(sed -n "s/^release_check=\([^|]*\)|.*/\1/p" "$conf"); }
check 'release_check：仓库声明了桌面冒烟、发布工具自测' release_checks
exit "$bad"
