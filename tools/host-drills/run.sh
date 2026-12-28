#!/usr/bin/env bash
# long-ok: this block is the help.
# Before a dev release: updates what the dev channel serves now to the packages in DIR, on a remote Linux host and on a Mac, and
# puts back an AIHub snapshot. The old packages come from this machine's mirror of the channel, each at its own version, as a
# release ships only what changed. Usage: run.sh DIR [linux|mac|restore]...   (default all three, side by side)
# Exits 0 when each one passed.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../release/lib/common.sh
. "$here/../release/lib/common.sh"
[[ -d ${1:-} ]] || { sed -n '2,/^set /{/^set /!p}' "$0" >&2; exit 2; }
new=$(realpath -- "$1") newv=$(dev_input_version "$1") || die "目录里没有同一个版本的包：$1"
shift
drills=("$@")
(( $# )) || drills=(linux mac restore)
mkdir -p "$RAW"
out=$(mktemp -d "$RAW/$(date -u +%Y-%m-%d-%H%M%S)-host-drills-XXXXXX") old=$out/old
trap 'rm -rf "$old"' EXIT
mkdir "$old"

channel=$MIRROR_ROOT/dl/channels/dev
live() { jq -r .payload "$channel/$1/manifest.json" | base64 -d | jq -r ".$2"; }
oldv=$(live bundle/linux-amd64 version)
for platform in linux-amd64 darwin-arm64; do
  tar=polyforge-host-$oldv-$platform.tar
  link_into "$channel/bundle/$platform/$oldv/$tar" "$old/$tar"
done
for series in mac linux-client/linux-amd64; do
  file=$(live "$series" file)
  link_into "$channel/$series/$file" "$old/$file"
done
oldtar=$old/polyforge-host-$oldv-linux-amd64.tar newtar=$new/polyforge-host-$newv-linux-amd64.tar
say "旧主机 $oldv $(tar -xOf "$oldtar" .release.json | jq -r .commit)"
say "新包 $newv，约 5 分钟，日志 $out"

linux() { "$here/linux/run.sh" "$oldtar" "$newtar"; }
mac() { "$here/mac/run.sh" "$old" "$oldv" "$new" "$newv"; }
restore() { node --conditions=source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$here/restore.mjs" "$oldtar" "$newtar"; }
declare -A pids=()
for d in "${drills[@]}"; do
  mkdir "$out/$d"
  DRILL_OUT=$out/$d "$d" > "$out/$d/run.log" 2>&1 & pids[$d]=$!
done
bad=0
for d in "${drills[@]}"; do
  if wait "${pids[$d]}"; then say "$d 通过 $out/$d"; else bad=1; say "$d 没有通过 $out/$d"; fi
done
exit "$bad"
