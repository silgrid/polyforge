#!/usr/bin/env bash
# dummy-items.sh OUT CHANNEL VERSION SEED: a dummy release for the channel pipeline tests: OUT/items.json with a mac ZIP and DMG and a
# Linux tar.gz, unique per version and SEED. Also run against the real VM, on channel `test` only.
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
printf 'dummy DMG %s (%s)\n' "$version" "$seed" > "$out/Polyforge-$version-arm64.dmg"
mkdir -p "$out/linux/$version" && printf 'dummy Linux client %s (%s)\n' "$version" "$seed" > "$out/linux/$version/VERSION.txt"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$out/linux" -cf - "$version" | gzip -n > "$out/Polyforge-$version-linux-amd64.tar.gz"
jq -n --arg c "$channel" --arg v "$version" --arg o "$out" '{channel: $c, version: $v, items: [
  {kind: "linux-client", arch: "amd64", file: "\($o)/Polyforge-\($v)-linux-amd64.tar.gz", payload: {note: "dummy test artifact"}},
  {kind: "mac-app", file: "\($o)/Polyforge-\($v)-arm64.zip", dmg: "\($o)/Polyforge-\($v)-arm64.dmg",
   payload: {arch: "arm64", minMacOS: "14.0", signing: "adhoc", note: "dummy test artifact"}}]}' > "$out/items.json"
