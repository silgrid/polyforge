#!/usr/bin/env bash
# A remote Linux host updates itself: ten throwaway containers side by side, as root and as an ordinary user, each installed at the
# old version over SSH. From the old page's card (three containers: two devices, a broken version, the disk; a bad network, a killed
# operation; busy steps, a forced update) and from the desktop app's host management, old and new. About 5 minutes.
# Usage: run.sh OLD.tar NEW.tar   Env: MODES (root user), ROUTES (card manage-old manage-new), ONLY (parts of card: a,b),
# DRILL_OUT (where the logs go; default a new directory under the release config's raw/). Exits 0 when every container passed.
set -uo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=../../release/lib/common.sh
. "$here/../../release/lib/common.sh"
(( $# == 2 )) || { sed -n '2,/^set /{/^set /!p}' "$0" >&2; exit 2; }
old=$(realpath -- "$1") new=$(realpath -- "$2") || exit 2
# The drill reaches its containers over this one's network, and runs them on its image, which has Node and sshd.
self=$(docker inspect "$(hostname)" --format '{{.Config.Image}} {{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' 2> /dev/null) ||
  die 'Linux 演练要在容器里跑'
read -r DRILL_IMAGE DRILL_NET _ <<< "$self"
out=${DRILL_OUT:-$(mkdir -p "$RAW" && mktemp -d "$RAW/$(date -u +%Y-%m-%d-%H%M%S)-linux-drill-XXXXXX")} || exit 1
DRILL_TMP=$(mktemp -d) || exit 1
DRILL_ID=${DRILL_TMP##*.}
export DRILL_IMAGE DRILL_NET DRILL_TMP DRILL_ID
trap 'docker ps -aq --filter "label=polyforge-drill=$DRILL_ID" | xargs -r docker rm -f > /dev/null; rm -rf "$DRILL_TMP"' EXIT
node=(node --conditions=source --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON)
# Both versions' sources once, before the containers' drills read them side by side.
"${node[@]}" -e "const lib = await import('$here/lib.ts'); for (const tar of process.argv.slice(1)) lib.sourceOf(lib.pkgVersion(tar).commit)" "$old" "$new" || exit 1
pids=()
go() {   # go MODE ROUTE [TAG PARTS]
  local name=$1-$2${3:-}
  mkdir -p "$out/$name"
  "${node[@]}" "$here/drill.ts" --mode "$1" --route "$2" --old "$old" --new "$new" --raw "$out/$name" ${3:+--tag="$3"} ${4:+--only="$4"} > "$out/$name.out" 2>&1 &
  pids+=($!)
}
for mode in ${MODES:-root user}; do
  for route in ${ROUTES:-card manage-old manage-new}; do
    if [[ $route != card ]]; then go "$mode" "$route"
    elif [[ -n ${ONLY:-} ]]; then go "$mode" card '' "$ONLY"
    else
      go "$mode" card -1 twoDevices,broken,disk
      go "$mode" card -2 badNetwork,killed,disk
      go "$mode" card -3 busy,forced
    fi
  done
done
bad=0
for p in "${pids[@]}"; do wait "$p" || bad=1; done
grep -h -E '\] (不通过|结束) ' "$out"/*.out
say "记录 $out"
exit "$bad"
