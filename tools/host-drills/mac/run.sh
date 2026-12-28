#!/usr/bin/env bash
# The Mac host and the Mac app update themselves, in throwaway containers: the shipped packages with Linux programs in place of
# the Mac's and stand-ins for what macOS brings (fake/, app/). Each drill has a container of its own. About 3 minutes.
# Usage: run.sh OLD_DIR OLD_HOST_VERSION NEW_DIR NEW_VERSION [DRILL]...   (default all of them)
# OLD_DIR holds the old host's linux-amd64 and darwin-arm64 tars and the old app's DMG and Linux package, which may be of another
# version than the host.
# long-ok: this block is the help.
#   main        the old app on the old host replaces itself with the new one, then updates the host from the menu bar
#   mainbad     from the menu bar to a version that never comes up: it goes back, data and logins kept
#   oldclient   the old app on the new host's page: its card updates the host
#   phone       another login updates the host: it sees percentage and steps, the menu follows, one notification at the end
#   phonebad    the same to a version that never comes up: it goes back, and that version is not offered again
#   forcequit   ⌘Q and 「强制退出」 in the middle of an update, the app opened again: the update ends by itself
#   rollback    「回到上一版本」: the old host's page opens in the new app, and the menu brings the new version again
#   interrupted the power cut during the download and during the update, then hostop gone too: the app picks each up; uninstall
#   selfupdate  the app replacing itself: put off, a wrong digest, a folder it cannot write, cancelled twice, then for real
# Env: DRILL_CPUS (cores per container, 4), DRILL_JOBS (containers at a time, 4), DRILL_OUT (where the logs go; default a new
# directory under the release config's raw/). A red drill has a FAIL line, most often with a timeout-*.png beside its log, or never
# got to 「全部通过」; it is named at the end and the exit code is 1.
set -euo pipefail
rig=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../../release/lib/common.sh
. "$rig/../../release/lib/common.sh"
(( $# >= 4 )) || { sed -n '2,/^set /{/^set /!p}' "$0" >&2; exit 2; }
old=$(realpath -- "$1") oldv=$2 new=$(realpath -- "$3") newv=$4
shift 4
drills=("$@")
(( $# )) || drills=(phonebad mainbad main oldclient phone forcequit rollback interrupted selfupdate)
out=${DRILL_OUT:-$(mkdir -p "$RAW" && mktemp -d "$RAW/$(date -u +%Y-%m-%d-%H%M%S)-mac-drill-XXXXXX")}
tag=polyforge-drill-mac-$$ image=polyforge-drill-mac
# docker reads the machine's paths; this shell may itself be in a container, whose mounts name them.
outside() {
  local from to
  while read -r from to; do
    if [[ $1 == "$to"/* ]]; then echo "$from${1#"$to"}"; return; fi
  done < <(docker inspect "$(hostname)" --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{println}}{{end}}' 2> /dev/null)
  echo "$1"
}
docker build -q -t "$image-base" - < "$REPO/.polyforge/Dockerfile.verify"
docker build -q -t "$image" --build-arg "BASE=$image-base" - < "$rig/Dockerfile"
clean() { docker ps -aq --filter "name=^$tag-" | xargs -r docker rm -f > /dev/null; docker volume rm -f "$tag" > /dev/null; }
trap clean EXIT
docker volume create "$tag" > /dev/null
box=(--network none --cpus "${DRILL_CPUS:-4}" --init -v "$(outside "$rig"):/rig:ro" --entrypoint bash)
docker run --name "$tag-prep" "${box[@]}" -v "$tag:/work" -v "$(outside "$old"):/old:ro" -v "$(outside "$new"):/new:ro" \
  -v "$(outside "$DMG_TOOLS"):/dmg:ro" "$image" /rig/prep.sh "$oldv" "$newv" 2>&1 | tee "$out/prep.log"
declare -A pids=()
for d in "${drills[@]}"; do
  while (( $(jobs -rp | wc -l) >= ${DRILL_JOBS:-4} )); do wait -n || true; done
  {
    code=0
    docker create --name "$tag-$d" --shm-size 512m "${box[@]}" -v "$tag:/work:ro" "$image" /rig/box.sh "$d" "$oldv" "$newv" > /dev/null
    timeout 1500 docker start -a "$tag-$d" 2>&1 | tee "$out/$d.log" || code=$?
    docker cp -q "$tag-$d:/run/rig/out" "$out/$d"
    docker cp -q "$tag-$d:/run/rig/cov" "$out/$d/cov"
    exit "$code"
  } & pids[$d]=$!
done
bad=0
for d in "${drills[@]}"; do wait "${pids[$d]}" || { bad=1; say "$d 没有通过"; }; done
# What only a Mac runs and these drills did not reach: for the reader, not a verdict.
docker run --rm --name "$tag-cov" --network none -v "$(outside "$rig"):/rig:ro" -v "$tag:/work:ro" -v "$(outside "$out"):/out" \
  --entrypoint node "$image" /rig/coverage.mjs "$newv" > "$out/coverage.txt" 2>&1 || true
for d in "${drills[@]}"; do find "$out/$d/cov" -name '*.json' -delete; done
say "记录 $out"
exit "$bad"
