#!/usr/bin/env bash
# run-check.sh NAME: one of the verify step's checks (VERIFY_ITEMS, lib/verify-items.sh: the same command and runner)
# on this checkout — what the repository's release_check= lines run when a change touches their paths, so a check the
# release seals is also what a work item's light verification ran. It needs this machine's release config (lib/config.sh:
# the desktop libraries, certutil and the other deps the checks use) and the checkout's dependencies, installed as the
# deps step installs them when node_modules is absent. test-desktop runs in a HEAD archive of its own (uncommitted
# changes are not included) with its dependencies installed there, so the checkout's node_modules is neither read nor
# written. Its output: the check's log;
# exit: the check's exit code (2: it could not run — unknown name, no config, the install failed).
set -uo pipefail
# shellcheck source=env-settings.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/env-settings.sh"
# shellcheck source=common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/common.sh"
name=${1:-}
[[ -n $name && " ${VERIFY_ITEMS[*]} " == *" $name "* ]] || { echo "run-check.sh：未知的子项「$name」（${VERIFY_ITEMS[*]}）" >&2; exit 2; }
DRY=0
work=$(mktemp -d "${TMPDIR:-/tmp}/run-check-XXXXXX") || exit 2
VERIFY_OUT=$work/out
mkdir -p "$VERIFY_OUT" || exit 2
if [[ $name == test-desktop ]]; then
  trap 'rm -rf "$work/source" "$work/source.tar"' EXIT
  mkdir -p "$work/source" || exit 2
  git -C "$REPO" archive --format=tar -o "$work/source.tar" HEAD || { echo "run-check.sh：git archive HEAD 失败" >&2; exit 2; }
  tar -x -C "$work/source" -f "$work/source.tar" || { echo "run-check.sh：解包 HEAD 快照失败（$work/source.tar）" >&2; exit 2; }
  snapshot_deps "$work/source" "$work/deps" || { echo "run-check.sh：装依赖失败（$work/deps-npm-ci.log）" >&2; exit 2; }
  verify_item "$name" "$work/source" "$work"
else
  if [[ ! -d $REPO/node_modules ]]; then
    snapshot_deps "$REPO" "$work/deps" || { echo "run-check.sh：装依赖失败（$work/deps-npm-ci.log）" >&2; exit 2; }
  fi
  verify_item "$name" "$REPO" "$work"
fi
rc=$(awk -F '\t' -v s="$name" '$1 == s { rc = $2 } END { print rc }' "$VERIFY_OUT/exit-codes.tsv" 2> /dev/null)
cat "$VERIFY_OUT/$name.log" 2> /dev/null
[[ $rc =~ ^[0-9]+$ ]] || { echo "run-check.sh：$name 没有退出码" >&2; exit 2; }
exit "$rc"
