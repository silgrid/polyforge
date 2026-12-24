#!/usr/bin/env bash
# sql-frozen.sh [REPO [STATE_DIR]]: the local gate's Q.sql-frozen item. Sources
# the release kit's common.sh for REPO and STATE_DIR and calls sql_frozen on
# HEAD against shipped_revs; the optional arguments override the repository
# and the release state directory (tests pass throwaway ones).
set -uo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../../release/lib/common.sh
. "$here/../../release/lib/common.sh"
repo=${1:-$REPO}
state_dir=${2:-$STATE_DIR}
mapfile -t revs < <(shipped_revs "$repo" "$state_dir")
if ((${#revs[@]})); then
  sql_frozen "$repo" HEAD "${revs[@]}" || exit $?
else
  sql_frozen "$repo" HEAD || exit $?
fi
echo "sql-frozen: HEAD 的 deploy/sql 与 ${#revs[@]} 个已发布版本一致"
