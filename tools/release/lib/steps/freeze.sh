#!/usr/bin/env bash
# freeze: the release's scope is one commit, the HEAD of the checkout this kit lives in (plan-repo §4). The checkout
# must be clean, detached and, given --commit, at that commit, and carry no fragment waiting to be assembled
# (common.sh fragments_assembled; preflight checked it; a resumed freeze checks again).
# git archive of the whole commit → W/source.tar → W/source (every later step reads W/source only: P = W/source/apps;
# pf builds from the same tar), W/source-commit.txt. Fingerprint: sha256 of W/source-files.sha256 (common.sh
# fingerprint_snapshot; package checks the snapshot did not drift). Against the last release's commit (LAST_COMMIT):
# git diff --name-status → W/source-changes-vs-last.txt. A resumed freeze starts over (W/source is replaced, so every
# later step runs again).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

commit=$(release_head) || die '没有可冻结的提交'
if dry; then
  note "发布提交 = $REPO 的 HEAD $commit：实跑要求工作树干净、detached$( [[ -z $WANT_COMMIT ]] || printf '、等于 --commit %s' "$WANT_COMMIT")"
  for c in checkout_clean checkout_detached; do why=$("$c") || note "实跑会停下：$why"; done
  why=$(fragments_assembled "$REPO" "$commit") || note "实跑会停下：$why"
else
  for c in checkout_clean checkout_detached; do why=$("$c") || die "$why"; done
  why=$(fragments_assembled "$REPO" "$commit") || die "$why"
  why=$(head_is "$WANT_COMMIT") || die "$why"
fi
run rm -rf "$W/source" "$W/source.tar"
run mkdir -p "$W/source"
run git -C "$REPO" archive --format=tar -o "$W/source.tar" "$commit"
run tar -x -C "$W/source" -f "$W/source.tar"
note "W/source-commit.txt ← $commit；指纹：W/source 下（略过 ${PRUNE_NAMES[*]}、${PRUNE_PATHS[*]}）每个文件的 sha256 → W/source-files.sha256，其 sha256 → W/source-fingerprint.txt"
note "快照的文件与符号链接数必须等于提交里的条目数（git ls-tree -r）"
note "对比上次发布的提交 ${LAST_COMMIT:-<无：dev.28 及以前从快照发布>}：git diff --name-status -M → W/source-changes-vs-last.txt"
if dry; then exit 0; fi

printf '%s\n' "$commit" > "$W/source-commit.txt"
fingerprint=$(fingerprint_snapshot "$W/source" "$W")
entries=$(git -C "$REPO" ls-tree -r --name-only "$commit" | wc -l)
got=$(( $(wc -l < "$W/source-files.sha256") + $(wc -l < "$W/source-symlinks.txt") ))
[[ $got == "$entries" ]] || die "快照有 $got 个文件与符号链接，提交 $commit 有 $entries 个条目（export-ignore？被略过的目录名下有跟踪文件？）"
say "发布提交 $commit（$(git -C "$REPO" log -1 --format='%cI %s' "$commit")）"
say "快照 W/source：$(wc -l < "$W/source-files.sha256") 个文件，符号链接 $(wc -l < "$W/source-symlinks.txt") 个，指纹 $fingerprint"
if [[ -z $LAST_COMMIT ]]; then
  say "上次发布 ${LAST_VERSION:-（无）} 没有记录提交号（dev.28 及以前从快照发布），不比较"
elif ! git -C "$REPO" cat-file -e "$LAST_COMMIT^{commit}" 2> /dev/null; then
  say "本 checkout 里没有上次发布的提交 $LAST_COMMIT（先 git fetch），不比较"
else
  git -C "$REPO" diff --name-status -M "$LAST_COMMIT" "$commit" > "$W/source-changes-vs-last.txt"
  say "相对上次发布 $LAST_VERSION（$LAST_COMMIT）：$(cut -c1 "$W/source-changes-vs-last.txt" | LC_ALL=C sort | uniq -c |
    awk '{ printf "%s%s %s", sep, $2, $1; sep = "，" }')（W/source-changes-vs-last.txt；M 改、A 增、D 删、R 改名）"
fi
