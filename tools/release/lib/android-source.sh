# shellcheck shell=bash
# android-source.sh: the Android source snapshot shared by android-pin.sh, android-smoke and tools/dev-build.sh.

# android_snapshot SRC DEST: the Android source tree SRC copied to DEST without build outputs, Gradle and Kotlin
# caches, local.properties and __pycache__, but with build/tsbridge/{tsbridge.aar,licenses-go.json} (the reproducible
# AAR the app links: build-aar.sh). android-pin.sh archives it next to the APK; rebuilds start from the same snapshot.
android_snapshot() {
  local src=$1 dest=$2 f
  [[ -f $src/app/build.gradle.kts && -f $src/build/tsbridge/tsbridge.aar ]] || { echo "android: $src 不是带 tsbridge.aar 的 V/android 源码" >&2; return 1; }
  rm -rf "$dest" && mkdir -p "$dest/build/tsbridge" || return 1
  (cd "$src" && tar --exclude=./build --exclude=./app/build --exclude=./.gradle --exclude=./.kotlin --exclude=./local.properties \
    --exclude=__pycache__ -cf - .) | tar -xf - -C "$dest" || return 1
  for f in tsbridge.aar licenses-go.json; do cp "$src/build/tsbridge/$f" "$dest/build/tsbridge/$f" || return 1; done
}
