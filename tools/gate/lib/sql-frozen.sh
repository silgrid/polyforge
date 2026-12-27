#!/usr/bin/env bash
# sql-frozen.sh [REPO [STATE_DIR]]: the local gate's Q.sql-frozen item. Sources
# the release kit's common.sh for REPO and STATE_DIR and calls sql_frozen on
# HEAD against shipped_revs; the optional arguments override the repository
# and the release state directory (tests pass throwaway ones). Without a
# release config, as in a work item's verification container, the shipped
# revisions are the tags alone; one PF_RELEASE_CONFIG names must exist.
set -uo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
lib=$here/../../release/lib
# shellcheck source=../../release/lib/config.sh
. "$lib/config.sh"
if [[ -n ${PF_RELEASE_CONFIG:-} || -f $(release_config_file) ]]; then
  # shellcheck source=../../release/lib/common.sh
  . "$lib/common.sh"
else
  # shellcheck source=../../release/lib/aihub-build.sh
  . "$lib/aihub-build.sh"
  REPO=$(cd -- "$here/../../.." && pwd -P) STATE_DIR=''
  echo '没有发布配置，只比对了 tag'
fi
repo=${1:-$REPO}
state_dir=${2:-$STATE_DIR}
list=$(shipped_revs "$repo" "$state_dir") || { echo '读不到已发布版本'; exit 1; }
revs=()
[[ -z $list ]] || mapfile -t revs <<< "$list"
if ((${#revs[@]})); then
  sql_frozen "$repo" HEAD "${revs[@]}" || exit $?
else
  sql_frozen "$repo" HEAD || exit $?
fi
echo "sql-frozen: HEAD 的 deploy/sql 与 ${#revs[@]} 个已发布版本一致"
