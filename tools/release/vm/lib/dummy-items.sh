#!/usr/bin/env bash
# dummy-items.sh OUT CHANNEL VERSION SEED: a dummy release for the channel pipeline tests (run-tests.sh with a fake VM,
# vm/channel-e2e.sh on the real VM, channel `test` only). Writes OUT/items.json plus
#   Polyforge-<VERSION>-arm64.zip    a real ZIP holding VERSION.txt (unique per version and SEED)
#   pf.zip runtime.zip station.zip workflows.zip  bundle components that stay the same for one SEED (shared blobs)
#   web.zip                           a component that changes with every version (its old blobs get pruned)
set -euo pipefail
out=$1 channel=$2 version=$3 seed=$4
[[ $channel == test ]] || { echo "dummy-items.sh: only channel test" >&2; exit 2; }
mkdir -p "$out"
zipit() {   # zipit FILE NAME TEXT: a one-member ZIP with a fixed timestamp
  python3 -I -c 'import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr(zipfile.ZipInfo(sys.argv[2], (2026, 1, 1, 0, 0, 0)), sys.argv[3])' "$1" "$2" "$3"
}
mac=$out/Polyforge-$version-arm64.zip
zipit "$mac" Polyforge.app/VERSION.txt "dummy Polyforge $version ($seed)"
for c in pf runtime station workflows; do zipit "$out/$c.zip" "$c/README" "dummy $c ($seed)"; done
zipit "$out/web.zip" web/index.html "dummy web $version ($seed)"
jq -n --arg c "$channel" --arg v "$version" --arg o "$out" '{channel: $c, version: $v, items: [
  {kind: "bundle", arch: "amd64", payload: {requires: {base: 1}},
   components: [("pf", "runtime", "station", "web", "workflows") | {name: ., file: "\($o)/\(.).zip", expanded: 1000}]},
  {kind: "mac-app", file: "\($o)/Polyforge-\($v)-arm64.zip",
   payload: {arch: "arm64", baseLevel: 1, minMacOS: "14.0", signing: "adhoc", note: "dummy test artifact"}}]}' > "$out/items.json"
