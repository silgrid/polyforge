#!/usr/bin/env bash
# Stages the Go package the iPhone app binds: the SAME tsbridge as the Android app (V/android/tsbridge, owned by the
# Android lane, read only here) plus the iOS overlay files in V/ios/tsbridge-ios/ (FetchDirect; build tag !android).
#   stage-tsbridge.sh <dest> [--with-tests]
# <dest> is emptied first. Without --with-tests only the package sources and go.mod/go.sum are copied (what gomobile
# binds); with it also the *_test.go files and tools/ (the Linux check script runs tests and golicenses there).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
src=$here/../android/tsbridge
dest=${1:?usage: stage-tsbridge.sh <dest> [--with-tests]}
tests=${2:-}
[[ -f $src/go.mod ]] || { echo "missing $src/go.mod" >&2; exit 1; }
case $dest in /|"$HOME"|"$here"*|"$src"*) echo "refusing to stage into $dest" >&2; exit 1 ;; esac
rm -rf "$dest"
mkdir -p "$dest"
cp "$src/go.mod" "$src/go.sum" "$dest/"
for f in "$src"/*.go "$here"/tsbridge-ios/*.go; do
  if [[ $f == *_test.go && $tests != --with-tests ]]; then continue; fi
  b=$(basename "$f")
  [[ -e $dest/$b ]] && { echo "overlay file $b collides with tsbridge/$b" >&2; exit 1; }
  cp "$f" "$dest/"
done
if [[ $tests == --with-tests ]]; then
  cp -R "$src/tools" "$dest/tools"
  [[ -d $src/cmd ]] && cp -R "$src/cmd" "$dest/cmd"
fi
echo "staged tsbridge ($(find "$dest" -maxdepth 1 -name '*.go' | wc -l) Go files) at $dest"
