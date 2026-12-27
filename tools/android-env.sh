#!/usr/bin/env bash
# The tools an Android build needs, pinned here (Linux x86_64). `tools/android-env.sh install` downloads the ones this
# machine lacks; sourced, it puts them on PATH. Gradle, gomobile and the Maven modules are pinned under apps/android.
export JAVA_HOME=$HOME/.local/jdk-21 ANDROID_HOME=$HOME/Android/Sdk GOROOT=$HOME/.local/go1.27 GOPATH=$HOME/.local/go1.27-path
export ANDROID_SDK_ROOT=$ANDROID_HOME ANDROID_NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358 GOTOOLCHAIN=local
export PATH=$GOPATH/bin:$GOROOT/bin:$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/36.0.0:$PATH

# directory | file in it that names the version | that text | sha256 | archive (one top directory)
android_tools() { cat <<TOOLS
$JAVA_HOME|release|"21.0.13.1+2-LTS"|bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e|https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz
$GOROOT|VERSION|go1.27.4|7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840|https://go.dev/dl/go1.27.4.linux-amd64.tar.gz
$ANDROID_HOME/build-tools/36.0.0|source.properties|Pkg.Revision=36.0.0|5d9ac77fb6ff43d9da518a337b4fcf8f9097113df531d99ccefe80ef7ce8250b|https://dl.google.com/android/repository/build-tools_r36_linux.zip
$ANDROID_HOME/platforms/android-36|source.properties|Pkg.Revision=2|37607369a28c5b640b3a7998868d45898ebcb777565a0e85f9acf36f29631d2e|https://dl.google.com/android/repository/platform-36_r02.zip
$ANDROID_NDK_HOME|source.properties|Pkg.Revision = 28.2.13676358|dfb20d396df28ca02a8c708314b814a4d961dc9074f9a161932746f815aa552f|https://dl.google.com/android/repository/android-ndk-r28c-linux.zip
$ANDROID_HOME/platform-tools|source.properties|Pkg.Revision=37.0.3|214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1|https://dl.google.com/android/repository/platform-tools_r37.0.3-linux.zip
TOOLS
}

android_install() (
  set -euo pipefail
  tmp=$(mktemp -d "$HOME/.android-env.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  while IFS='|' read -r dir file text sha url; do
    if grep -qsF -- "$text" "$dir/$file"; then echo "ok   $dir"; continue; fi
    echo "get  $url"
    curl -fsSL --proto '=https' -o "$tmp/archive" "$url"
    echo "$sha  $tmp/archive" | sha256sum -c --quiet
    mkdir "$tmp/out"
    if [[ $url == *.zip ]]; then unzip -q "$tmp/archive" -d "$tmp/out"; else tar -xzf "$tmp/archive" -C "$tmp/out"; fi
    rm -rf "$dir"
    mkdir -p "$(dirname "$dir")"
    mv "$tmp"/out/* "$dir"
    rm -rf "$tmp/out"
  done < <(android_tools)
)

if [[ ${BASH_SOURCE[0]:-} == "$0" ]]; then
  [[ ${1:-} == install && $# == 1 ]] || { echo 'Usage: tools/android-env.sh install   (or source it)' >&2; exit 2; }
  android_install
fi
