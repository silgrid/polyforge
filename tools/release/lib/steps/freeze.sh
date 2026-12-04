#!/usr/bin/env bash
# freeze: the release's scope. V's FREEZE_DIRS (client/, workstation/, site/, ios/; without node_modules, out, release, .cache, test-results)
# are copied to W/source; every later step reads W/source only. At the copy V must equal W/source byte for byte.
# Fingerprint: sha256 of W/source-files.sha256. Against the last release's snapshot: changed and added/removed files.
# A resumed freeze starts over (W/source is replaced, so every later step runs again).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

excludes=()
for name in "${PRUNE_NAMES[@]}"; do excludes+=(--exclude "$name"); done
run rm -rf "$W/source"
run mkdir -p "$W/source"
dirs=()
for d in "${FREEZE_DIRS[@]}"; do dirs+=("$V/$d"); done
run rsync -a "${excludes[@]}" "${dirs[@]}" "$W/source/"
note "指纹：W/source 下（略过 ${PRUNE_NAMES[*]}）每个文件的 sha256 → W/source-files.sha256，其 sha256 → W/source-fingerprint.txt"
note "V 同法算 → W/v-files.sha256，必须与 W/source-files.sha256 逐字节相同"
note "对比上次发布 ${LAST_VERSION:-<无>} 的快照 ${LAST_RUN:-<无>}/source-files.sha256 → W/source-{changed,added-removed}-vs-last.txt"
if dry; then exit 0; fi

fingerprint=$(fingerprint_snapshot "$W/source" "$W")
mkdir -p "$W/v-check"
fingerprint_snapshot "$V" "$W/v-check" > /dev/null   # V's FREEZE_DIRS are the content we compare
frozen_re=$(IFS='|'; echo "${FREEZE_DIRS[*]}")
grep -E "  \./($frozen_re)/" "$W/v-check/source-files.sha256" > "$W/v-files.sha256" || true
grep -E "^symlink \./($frozen_re)/" "$W/v-check/source-symlinks.txt" > "$W/v-symlinks.txt" || true
rm -rf "$W/v-check"
cmp "$W/source-files.sha256" "$W/v-files.sha256" || die 'V 在复制时与快照不同（V 正在被改？）'
cmp "$W/source-symlinks.txt" "$W/v-symlinks.txt" || die 'V 的符号链接与快照不同'
say "快照 W/source：$(wc -l < "$W/source-files.sha256") 个文件，符号链接 $(wc -l < "$W/source-symlinks.txt") 个，指纹 $fingerprint"
if [[ -n ${LAST_RUN:-} && -f $LAST_RUN/source-files.sha256 ]]; then
  diff <(cut -c67- "$LAST_RUN/source-files.sha256" | LC_ALL=C sort) <(cut -c67- "$W/source-files.sha256" | LC_ALL=C sort) \
    > "$W/source-added-removed-vs-last.txt" || true
  join -j 2 <(awk '{print $1, $2}' "$LAST_RUN/source-files.sha256" | LC_ALL=C sort -k2) \
            <(awk '{print $1, $2}' "$W/source-files.sha256" | LC_ALL=C sort -k2) | awk '$2 != $3 {print $1}' \
    > "$W/source-changed-vs-last.txt"
  say "相对上次发布 $LAST_VERSION：改动 $(wc -l < "$W/source-changed-vs-last.txt") 个，增删 $(grep -c '^[<>]' "$W/source-added-removed-vs-last.txt" || true) 个"
else
  say '没有上次发布的快照可比'
fi
