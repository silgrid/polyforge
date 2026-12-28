#!/usr/bin/env bash
# post.sh [--repo OWNER/NAME] [--records DIR] [--public-key PEM] COMMIT: puts the gate's signed result of COMMIT on GitHub, after
# COMMIT is pushed (a comment or a status needs a commit GitHub has): the commit comment gate-verify reads, the status pf-gate,
# then a re-run of the gate-verify jobs that gave up waiting. gh's own stored login only: no token in argv or the environment.
set -euo pipefail
GATE=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)
gh=${GATE_GH:-gh}
repo='' records='' pem=$GATE/release-public.pem
while (( $# > 1 )); do
  case $1 in
    --repo) repo=$2; shift 2 ;;
    --records) records=$2; shift 2 ;;
    --public-key) pem=$2; shift 2 ;;
    *) break ;;
  esac
done
(( $# == 1 )) || { echo 'usage: post.sh [--repo OWNER/NAME] [--records DIR] [--public-key PEM] COMMIT' >&2; exit 2; }
commit=$(git -C "$GATE" rev-parse --verify "$1^{commit}") || exit 2
if [[ -z $records ]]; then
  records=$(bash -c '. "$1"; printf "%s\n" "$GATE_RECORDS"' _ "$GATE/../release/lib/common.sh")
fi
if [[ -z $repo ]]; then
  repo=$(git -C "$GATE" remote get-url origin | sed -E 's#^(https://github\.com/|git@github\.com:)##; s#\.git$##')
fi
[[ $repo =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "post.sh: no GitHub repository ($repo)" >&2; exit 2; }
result=$records/$commit.result
[[ -f $result ]] || { echo "post.sh: no signed result $result (tools/gate/gate.sh first)" >&2; exit 1; }
# the result must verify with the pinned key before it goes out
if out=$(node "$GATE/result.mjs" verify --public-key "$pem" --commit "$commit" --groups "$GATE/groups.tsv" "$result" 2>&1); then
  state=success
else
  case $out in *'gate result of '*) state=failure ;; *) echo "post.sh: $out" >&2; exit 1 ;; esac
fi
"$gh" api "repos/$repo/commits/$commit" --silent || { echo "post.sh: GitHub does not have $commit yet: push it first" >&2; exit 1; }
body=$(mktemp)
trap 'rm -f "$body"' EXIT
node "$GATE/result.mjs" comment "$result" > "$body"
url=$("$gh" api -X POST "repos/$repo/commits/$commit/comments" -F "body=@$body" --jq .html_url)
"$gh" api -X POST "repos/$repo/statuses/$commit" -f "state=$state" -f context=pf-gate \
  -f "description=local gate: ${out:0:100}" -f "target_url=$url" --silent
echo "post.sh: $commit $state, result at $url"
while read -r id; do
  [[ -n $id ]] || continue
  "$gh" run rerun "$id" --repo "$repo" --failed && echo "post.sh: re-ran gate-verify run $id"
done < <("$gh" run list --repo "$repo" --commit "$commit" --workflow pf-ci.yml --json databaseId,conclusion \
  --jq '.[] | select(.conclusion == "failure") | .databaseId')
