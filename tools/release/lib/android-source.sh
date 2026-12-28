# shellcheck shell=bash
# android_snapshot SRC DEST: SRC without build outputs, caches and local.properties, but with the tsbridge AAR the app links. The one
# snapshot for android-pin.sh, android-smoke and tools/dev-build.sh, so that a rebuild starts from the archived tree.
android_snapshot() {
  local src=$1 dest=$2 f
  [[ -f $src/app/build.gradle.kts && -f $src/build/tsbridge/tsbridge.aar ]] || { echo "android: $src 不是带 tsbridge.aar 的 V/android 源码" >&2; return 1; }
  rm -rf "$dest" && mkdir -p "$dest/build/tsbridge" || return 1
  (cd "$src" && tar --exclude=./build --exclude=./app/build --exclude=./.gradle --exclude=./.kotlin --exclude=./local.properties \
    --exclude=__pycache__ -cf - .) | tar -xf - -C "$dest" || return 1
  for f in tsbridge.aar licenses-go.json; do cp "$src/build/tsbridge/$f" "$dest/build/tsbridge/$f" || return 1; done
}
