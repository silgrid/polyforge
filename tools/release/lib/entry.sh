# shellcheck shell=bash
# Sourced by dev-release.sh before its arguments are parsed and by lib/common.sh: what both need before release settings.

# shellcheck disable=SC2034 # Used by the sourcing entry points.
LINE=0.3.0

die() { printf '错误：%s\n' "$*" >&2; exit 1; }

release_head() {
  GIT_NO_LAZY_FETCH=1 git -C "$REPO" rev-parse --verify --quiet 'HEAD^{commit}' || { echo "$REPO 不是 git checkout（或还没有提交）" >&2; return 1; }
}

verify_release_commit() {   # COMMIT HEAD: print the resolved commit only when it is HEAD
  local want
  want=$(GIT_NO_LAZY_FETCH=1 git -C "$REPO" rev-parse --verify --quiet --end-of-options "$1^{commit}") || die "--commit：本 checkout 里没有提交 $1"
  [[ $want == "$2" ]] || die "--commit $1 是 $want，但 HEAD 是 $2：把发布 worktree 移到它上面（README：发布 worktree）"
  printf '%s\n' "$want"
}
