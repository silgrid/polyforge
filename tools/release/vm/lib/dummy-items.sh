#!/usr/bin/env bash
# dummy-items.sh OUT CHANNEL VERSION SEED: a dummy release for the channel pipeline tests (run-tests.sh with a fake VM,
# vm/channel-e2e.sh on the real VM, channel `test` only). Writes OUT/items.json plus
#   Polyforge-<VERSION>-arm64.zip         a real ZIP holding VERSION.txt (unique per version and SEED)
#   Polyforge-<VERSION>-linux-amd64.tar.gz  a real tar.gz holding VERSION.txt (the Linux client's series)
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
mkdir -p "$out/linux/$version" && printf 'dummy Linux client %s (%s)\n' "$version" "$seed" > "$out/linux/$version/VERSION.txt"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$out/linux" -cf - "$version" | gzip -n > "$out/Polyforge-$version-linux-amd64.tar.gz"
jq -n --arg c "$channel" --arg v "$version" --arg o "$out" '{channel: $c, version: $v, items: [
  {kind: "linux-client", arch: "amd64", file: "\($o)/Polyforge-\($v)-linux-amd64.tar.gz", payload: {note: "dummy test artifact"}},
  {kind: "mac-app", file: "\($o)/Polyforge-\($v)-arm64.zip",
   payload: {arch: "arm64", minMacOS: "14.0", signing: "adhoc", note: "dummy test artifact"}}]}' > "$out/items.json"
