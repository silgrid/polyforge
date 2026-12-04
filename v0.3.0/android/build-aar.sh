#!/usr/bin/env bash
# Builds tsbridge.aar (gomobile bind of ./tsbridge) into build/tsbridge/ for the Gradle app (plan-android §2.7.1, S8),
# reproducibly: the same sources and toolchain give a byte-identical AAR wherever the checkout lives (the sources are
# staged at the fixed path $STAGE, because gomobile's generated main module records the package's directory in the
# binary's build info; -trimpath removes the other paths; gomobile writes zip entries with a fixed date).
#   ABIS: comma list of gomobile targets, default "android/arm64,android/amd64" (phone + Redroid/CI debug).
# After the build: every PT_LOAD segment of every libgojni.so must be 16 KB aligned (exit 1 otherwise), and
# build/tsbridge/licenses-go.json lists the Go modules linked into the AAR with their license texts (tools/golicenses,
# shown in the app's 设置 → 开源许可 together with the Maven dependencies).
# Needs the toolchain from ~/.local/pf286-android-env.sh (Go 1.27, NDK r28c, JDK 21); gomobile/gobind come from the
# tool directives in tsbridge/go.mod (the pinned x/mobile with a current x/tools).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${ANDROID_HOME:?source ~/.local/pf286-android-env.sh}" "${ANDROID_NDK_HOME:?}"
targets=${ABIS:-android/arm64,android/amd64}
out=$here/build/tsbridge
STAGE=${STAGE:-/tmp/polyforge-tsbridge-build}
mkdir -p "$out"
exec 9>"$STAGE.lock"
flock 9
rm -rf "$STAGE"
mkdir -p "$STAGE"
# the package sources only (no tests, no test tooling), at a fixed path
cp "$here"/tsbridge/go.mod "$here"/tsbridge/go.sum "$STAGE"/
for f in "$here"/tsbridge/*.go; do [[ $f == *_test.go ]] || cp "$f" "$STAGE"/; done
cd "$STAGE"
go install tool
# -tags ts_omit_logtail: never upload logs to log.tailscale.com (A18).
# max-page-size=16384: 16 KB page alignment of libgojni.so (Android 15+ 16 KB devices).
gomobile bind -target "$targets" -androidapi 26 -javapkg dev.polyforge -trimpath \
  -tags ts_omit_logtail \
  -ldflags "-s -w -buildid= -linkmode=external -extldflags=-Wl,-z,max-page-size=16384,--build-id=none" \
  -o "$out/tsbridge.aar" .
# 16 KB alignment gate
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -q "$out/tsbridge.aar" 'jni/*' -d "$tmp"
readelf=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf
for so in "$tmp"/jni/*/libgojni.so; do
  bad=$("$readelf" -lW "$so" | awk '$1=="LOAD" && $NF!="0x4000"')
  if [[ -n $bad ]]; then echo "not 16 KB aligned: ${so#"$tmp"/}" >&2; echo "$bad" >&2; exit 1; fi
  echo "16 KB aligned: ${so#"$tmp"/} $(sha256sum "$so" | cut -c1-16)"
done
# open-source license list of the linked Go modules (GOOS=android, the same tags)
(cd "$here/tsbridge" && go run ./tools/golicenses -goos android -goarch arm64 -tags ts_omit_logtail . >"$out/licenses-go.json")
ls -l "$out/tsbridge.aar" "$out/licenses-go.json"
sha256sum "$out/tsbridge.aar"
