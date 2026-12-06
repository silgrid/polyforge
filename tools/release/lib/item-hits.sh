#!/usr/bin/env bash
# item-hits.sh REPO A B: which of the core verification's checks (VERIFY_ITEMS, lib/verify-items.sh) a change from
# commit A to commit B in the checkout REPO can change, by the same inputs verify's per-check reuse judges with
# (README「按项复用」, owner 12-05). One line per check, in VERIFY_ITEMS order: "<check>\tkeep" (no changed file is one of
# its inputs: A's result for it still holds) or "<check>\trun\t<why>". A changed file no input list and no
# VERIFY_NOT_INPUTS entry names, or an unreadable diff (an unknown commit), makes every check run.
# Readers: a dev session's gates (their run-g.sh: G8 reuses a check's earlier result per check, README「复用」); the
# release kit itself calls verify_plan. No release config is read (verify-items.sh alone is sourced): it runs anywhere a
# checkout is, like lib/toolchain-fingerprint.sh. Exit 2 on a wrong argument count.
set -uo pipefail
(($# == 3)) || { echo 'usage: item-hits.sh REPO A B' >&2; exit 2; }
# shellcheck source=verify-items.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/verify-items.sh"
hits=$(verify_diff_hits "$1" "$2" "$3")
for name in "${VERIFY_ITEMS[@]}"; do
  if [[ $hits == '?'* ]]; then
    printf '%s\trun\t%s..%s 改了判断不了的 %s\n' "$name" "${2:0:12}" "${3:0:12}" "${hits#?}"
  elif [[ $hits == *" $name "* ]]; then
    printf '%s\trun\t%s..%s 改了它的输入\n' "$name" "${2:0:12}" "${3:0:12}"
  else
    printf '%s\tkeep\n' "$name"
  fi
done
