#!/usr/bin/env bash
# Usage: dev-packages.sh COMMIT. The last line is OUT-READY VERSION DIR.
set -uo pipefail
KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=lib/env-settings.sh
. "$KIT/lib/env-settings.sh"
# shellcheck source=lib/common.sh
. "$KIT/lib/common.sh"
unset TAR_OPTIONS
(( $# == 1 )) || { echo 'usage: dev-packages.sh COMMIT' >&2; exit 2; }
head=$(release_head) || exit 1
commit=$(verify_release_commit "$1" "$head") || exit 1
why=$(checkout_clean) || die "$why"
cd "$REPO" || exit 1
while read -r mode _ _ f; do
  [[ $(stat -c 100%a "$f") == "$mode" ]] || die "$f 的权限不是提交里的 $mode"
done < <(git ls-files -s)

mkdir -p "$RAW" && run=$(mktemp -d "$RAW/$(date -u +%Y-%m-%d-%H%M%S)-dev-packages-XXXXXX") && mkdir "$run/logs" "$run/out" || exit 1
say "日志 $run/logs"
step() {
  local name=$1 began=$SECONDS
  shift
  "$@" > "$run/logs/$name.log" 2>&1 || return 1
  say "$name $(( SECONDS - began ))s"
}
report() { tail -n 15 "$run/logs/$1.log"; printf '错误：%s 失败：%s\n' "$1" "$run/logs/$1.log" >&2; }
first() { step "$@" || { report "$1"; exit 1; }; }
names=() pids=()
together() { step "$@" & names+=("$1") pids+=("$!"); }
android_env() (android_env_source; exec "$@")

first tags git fetch --tags origin
first npm-ci npm ci
version=$(node "$LIB/dev-channel-version.mjs" "$LINE" "$(date -u +%Y%m%d)") || exit 1
say "版本 $version"
P=$APPS
first node-darwin runtime_dir darwin-arm64
node=$(jq -r .version "$P/station/bundle/runtime.json")
first pf-pty env GOWORK=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags '-s -w -buildid=' -o "$run/pf-pty" ./cmd/pf-pty
# The client builds copy the checkout: a directory the Android build adds meanwhile fails their tar.
mkdir -p apps/android/build || exit 1
# Without the Android tools: their Go is another one than the publish recomputes the AIHub's digest with.
together aihub tools/dev-build.sh aihub --version "$version"
for arch in amd64 arm64; do
  together "host-linux-$arch" android_env tools/dev-build.sh host --os linux --arch "$arch" --version "$version" --min-client "$LINE"
done
together host-darwin-arm64 android_env tools/dev-build.sh host --os darwin --arch arm64 --version "$version" --min-client "$LINE" \
  --runtime-tarball "$ARTIFACTS/node/$node/node-v$node-darwin-arm64.tar.gz" --pf-pty "$run/pf-pty"
together client-linux android_env tools/dev-build.sh client --os linux --app-release "$version"
together client-windows android_env tools/dev-build.sh client --os windows --app-release "$version"
together client-darwin android_env tools/dev-build.sh client --os darwin --app-release "$version" --rcodesign "$RCODESIGN" --dmg-tools "$DMG_TOOLS"
together android android_env tools/dev-build.sh android --version "$version"
failed=()
for i in "${!pids[@]}"; do wait "${pids[i]}" || failed+=("${names[i]}"); done
for name in "${failed[@]}"; do report "$name"; done
(( ${#failed[@]} == 0 )) || exit 1

find "$HOME/.polyforge/dev-builds" -type f -name "*$version*" -exec cp -p -t "$run/out" {} + || die "产物没有复制全：$run/out"
why=$(checkout_clean) || die "打包改动了仓库：$why"
say "提交 $commit"
say "OUT-READY $version $run/out"
