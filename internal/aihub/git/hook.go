package git

// refs/pf-task/<repo> mirrors a task repo's own history: it may hold submodules and be rewritten, so the gitlink and
// non-fast-forward rules do not apply.

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

func hookTemplate(defaultMaxBlob, defaultMaxTaskBlob int64) string {
	return fmt.Sprintf(`#!/usr/bin/env bash
# aihub pre-receive (v1). Rejects the WHOLE push on any violation.
# Fail-closed: any check command that errors rejects the push.
set -u -o pipefail
MAXBLOB="${GIT_PF_MAX_BLOB:-%d}"
MAXTASKBLOB="${GIT_PF_MAX_TASK_BLOB:-%d}"
zero=0000000000000000000000000000000000000000
reject() { echo "aihub: $*" >&2; exit 1; }

while read -r old new ref; do
  # Task-repo WIP namespace: a scratch snapshot of a task repo's
  # uncommitted work, superseded (non-fast-forward) or deleted at
  # every close. Deletion and force are allowed; only the objects new to
  # the repo face the carrier blob limit; no gitlink invariant.
  case "$ref" in refs/pf-wip/*)
    [ "$new" = "$zero" ] && continue
    badblob=$(git rev-list --objects "$new" --not --all | awk '{print $1}' \
      | git cat-file --batch-check='%%(objecttype) %%(objectsize) %%(objectname)' \
      | awk -v max="$MAXTASKBLOB" '$1=="blob" && $2>max {print $3" ("$2" bytes)"}') \
      || reject "blob size check failed for $ref (rev-list/cat-file pipeline)"
    [ -z "$badblob" ] || reject "blob exceeds the ${MAXTASKBLOB}-byte limit: $badblob"
    continue ;;
  esac

  [ "$new" = "$zero" ] && reject "ref deletion is not allowed ($ref)"

  if [ "$old" != "$zero" ]; then
    # Carrier refs may move non-fast-forward: a same-line rewind rewrites a
    # carried commit, and the daemon replaces only content-contained rewinds
    # under a lease. Deletion above still applies.
    case "$ref" in refs/pf-task/*) ;;
      *) git merge-base --is-ancestor "$old" "$new" \
        || reject "non-fast-forward push to $ref is not allowed" ;;
    esac
    range="$old..$new"
  else
    range="$new"
  fi

  # blob size limit (every ref; the carrier namespace has its own,
  # larger limit: task-repo history includes the upstream's).
  limit="$MAXBLOB"
  case "$ref" in refs/pf-task/*) limit="$MAXTASKBLOB" ;; esac
  badblob=$(git rev-list --objects "$range" | awk '{print $1}' \
    | git cat-file --batch-check='%%(objecttype) %%(objectsize) %%(objectname)' \
    | awk -v max="$limit" '$1=="blob" && $2>max {print $3" ("$2" bytes)"}') \
    || reject "blob size check failed for $ref (rev-list/cat-file pipeline)"
  [ -z "$badblob" ] || reject "blob exceeds the ${limit}-byte limit: $badblob"

  # Task-repo carrier namespace: foreign (task-repo) history — the
  # chain-only gitlink invariant stops here. Deletion and the blob limit
  # above stay for every ref; fast-forward is relaxed above for this
  # namespace only.
  case "$ref" in refs/pf-task/*) continue ;; esac

  # gitlink: mode 160000 entries are submodule commits; the capsule chain
  # must stay a single flat history. Both commands are checked explicitly
  # (fail-closed), and the ls-tree output is judged line by line — a
  # failed grep's exit status would be indistinguishable from "no match".
  commits=$(git rev-list "$range") \
    || reject "gitlink check failed for $ref (git rev-list)"
  for c in $commits; do
    entries=$(git ls-tree -r "$c") \
      || reject "gitlink check failed for commit $c (git ls-tree)"
    while IFS= read -r entry; do
      case "$entry" in
      160000\ *) reject "gitlink (mode 160000) in commit $c is not allowed" ;;
      esac
    done <<ENTRIES
$entries
ENTRIES
  done

done
exit 0
`, defaultMaxBlob, defaultMaxTaskBlob)
}

func writeHook(path string, maxBlob, maxTaskBlob int64) error {
	body := hookTemplate(maxBlob, maxTaskBlob)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	return atomicfile.Write(path, []byte(body), 0o755)
}
