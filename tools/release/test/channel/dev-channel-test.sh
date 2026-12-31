#!/usr/bin/env bash
# shellcheck disable=SC2016
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
KITDIR=$(cd -- "$HERE/../.." && pwd -P)
REPO=$(cd -- "$KITDIR/../.." && pwd -P)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { local n=$1; shift; if ( "$@" ) > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$n"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
rc_is() { local n=$1 want=$2; shift 2; ( "$@" ) > "$T/out" 2>&1; local rc=$?
  if [[ $rc == "$want" ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 rc=%s 得 %s\n' "$n" "$want" "$rc"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
blocked() { local n=$1 pattern=$2; shift 2; ( "$@" ) > "$T/out" 2>&1; local rc=$?
  if [[ $rc == 1 ]] && grep -Eq -- "$pattern" "$T/out"; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 rc=1 且匹配 %s（实际 rc=%s）\n' "$n" "$pattern" "$rc"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
write_content_digest() {
  local dir=$1 f=$2 d
  case $f in
    polyforge-host-*.tar) d=$(node "$KITDIR/lib/content-digest.mjs" native-host "$dir/$f") ;;
    Polyforge-*.dmg) d=$(node "$KITDIR/lib/content-digest.mjs" mac-app "$dir/$f" --dmg-tools "$T/dmgtools") ;;
    Polyforge-*.tar.gz) d=$(node "$KITDIR/lib/content-digest.mjs" linux-client "$dir/$f") ;;
    Polyforge-*.exe) d=$(node "$KITDIR/lib/content-digest.mjs" windows-client "$dir/$f") ;;
    polyforge-android-*.apk) d=$(node "$KITDIR/lib/content-digest.mjs" android "$dir/$f" "$dir/${f%-arm64.apk}-src.tar.gz") ;;
    *) echo "unknown fixture $f" >&2; return 1 ;;
  esac
  printf '%s  %s\n' "$d" "$f" > "$dir/$f.content-digest"
}
repack_file() {
  local dir=$1 v=$2 kind=$3 tmp; shift 3; tmp=$(mktemp -d)
  node "$HERE/asar-fixture.mjs" ${TRUNCATE:+--truncate} "$tmp/app.asar" "$@"
  if [[ $kind == linux ]]; then
    mkdir -p "$tmp/vol/0.3.0-dev/resources"; cp "$tmp/app.asar" "$tmp/vol/0.3.0-dev/resources/app.asar"
    tar -czf "$dir/Polyforge-$v-linux-amd64.tar.gz" -C "$tmp/vol" 0.3.0-dev
    (cd "$dir" && sha256sum "Polyforge-$v-linux-amd64.tar.gz") > "$dir/Polyforge-$v-linux-amd64.tar.gz.sha256"
    write_content_digest "$dir" "Polyforge-$v-linux-amd64.tar.gz"
  elif [[ $kind == windows ]]; then
    mkdir -p "$tmp/vol/resources"; cp "$tmp/app.asar" "$tmp/vol/resources/app.asar"
    windows_input "$dir" "$v" "$tmp/vol"
  else
    mkdir -p "$tmp/vol/Polyforge Dev.app/Contents/Resources"
    info_plist > "$tmp/vol/Polyforge Dev.app/Contents/Info.plist"
    cp "$tmp/app.asar" "$tmp/vol/Polyforge Dev.app/Contents/Resources/app.asar"
    tar -cf "$dir/Polyforge-$v-arm64.dmg" -C "$tmp/vol" "Polyforge Dev.app"
    (cd "$dir" && sha256sum "Polyforge-$v-arm64.dmg") > "$dir/Polyforge-$v-arm64.dmg.sha256"
    write_content_digest "$dir" "Polyforge-$v-arm64.dmg"
  fi
  rm -rf "$tmp"
}

windows_input() {
  local dir=$1 f=Polyforge-$2-windows-amd64.exe
  "$HERE/windows-fixture.sh" "$dir/$f" "$3"
  (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"
  write_content_digest "$dir" "$f"
}

mkdir -p "$T/bin" "$T/target" "$T/dmgtools" "$T/home" "$T/bt"
cat > "$T/bt/aapt2" <<'BT'
#!/bin/sh
for last; do :; done
pkg=$(sed -n 's/^package=//p' "$last"); v=$(sed -n 's/^version=//p' "$last"); code=$(sed -n 's/^code=//p' "$last")
echo "package: name='$pkg' versionCode='$code' versionName='$v'"
echo "minSdkVersion:'26'"
echo "native-code: 'arm64-v8a'"
BT
cat > "$T/bt/apksigner" <<'BT'
#!/bin/sh
for last; do :; done
cert=$(sed -n 's/^cert=//p' "$last")
echo "Signer #1 certificate DN: C=US, O=Android, CN=Android Debug"
echo "Signer #1 certificate SHA-256 digest: $cert"
BT
chmod +x "$T/bt/aapt2" "$T/bt/apksigner"
export ANDROID_BUILD_TOOLS=$T/bt
openssl genpkey -algorithm ed25519 -out "$T/key.pem" 2> /dev/null
openssl pkey -in "$T/key.pem" -pubout -out "$T/pub.pem" 2> /dev/null
chmod 600 "$T/key.pem"
openssl genpkey -algorithm ed25519 -out "$T/ssh-key.pem" 2> /dev/null
chmod 600 "$T/ssh-key.pem"
cat > "$T/release.env" <<CFG
PF_RELEASE_PUBLIC_KEY=$T/pub.pem
PF_RELEASE_DATA_DIR=$T/data
PF_RELEASE_DL_ORIGIN=https://dl.example.test
PF_RELEASE_SITE_ORIGIN=https://site.example.test
PF_RELEASE_SIGNING_KEY=$T/key.pem
PF_RELEASE_MIRROR=$T/mirror
PF_RELEASE_STATE_DIR=$T/state
PF_RELEASE_SCRATCH=$T/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=devpub
PF_RELEASE_VM_PUB_KEY=$T/ssh-key.pem
CFG
chmod 600 "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env

VMROOT=$T/vmroot
MIRROR=$T/mirror
mkdir -p "$VMROOT/incoming" "$MIRROR" "$T/sessions" "$T/raw"
printf '#!/bin/sh\nPF_CHANNEL_ROOT=%s exec python3 -I %s "$@"\n' "$VMROOT" "$KITDIR/vm/files/pf-channel" > "$T/target/pf-channel"
sed -e "s#^PF_CHANNEL=.*#PF_CHANNEL=$T/target/pf-channel#" -e 's#^RRSYNC=.*#RRSYNC=/bin/false#' \
  "$KITDIR/vm/files/pf-channel-ssh" > "$T/target/pf-channel-ssh"
chmod +x "$T/target/pf-channel" "$T/target/pf-channel-ssh"
cat > "$T/bin/ssh" <<EOF
#!/bin/bash
for a; do last=\$a; done
SSH_ORIGINAL_COMMAND=\$last exec sh $T/target/pf-channel-ssh
EOF
cat > "$T/bin/rsync" <<EOF
#!/bin/bash
src= dst=
while (( \$# )); do case \$1 in -e) shift 2 ;; -*) shift ;; *) if [[ -z \$src ]]; then src=\$1; else dst=\$1; fi; shift ;; esac; done
run=\${dst#*:}; run=\${run%/}
mkdir -p "$VMROOT/incoming/\$run" && cp -a "\$src." "$VMROOT/incoming/\$run/"
EOF
cat > "$T/bin/curl" <<EOF
#!/bin/bash
out= fmt= url= f=0
while (( \$# )); do case \$1 in -o) out=\$2; shift 2 ;; -w) fmt=\$2; shift 2 ;; --max-time) shift 2 ;; -f*|-*f*) f=1; shift ;; -*) shift ;; *) url=\$1; shift ;; esac; done
corrupt=\${FAKE_CURL_CORRUPT:-0}
code=404; path=''; redirect=''
case \$url in
  https://dl.example.test/*)
    rel=\${url#https://dl.example.test/}
    if [[ \$rel =~ ^channels/([^/]+)/(.+)/latest\$ ]]; then
      ch=\${BASH_REMATCH[1]}; series=\${BASH_REMATCH[2]}; alias="$VMROOT/latest/\$ch/\$series"
      if [[ -f \$alias ]]; then code=302; redirect="https://dl.example.test/channels/\$ch/\$series/\$(cat "\$alias")"; fi
    elif [[ \$rel =~ ^channels/([^/]+)/mac/latest\.dmg\$ ]]; then
      ch=\${BASH_REMATCH[1]}; alias="$VMROOT/latest/\$ch/mac.dmg"
      if [[ -f \$alias ]]; then code=302; redirect="https://dl.example.test/channels/\$ch/mac/\$(cat "\$alias")"; fi
    else
      path="$VMROOT/dl/\$rel"; [[ -f \$path ]] && code=200
    fi ;;
  https://site.example.test/*)
    path="$VMROOT/site/\${url#https://site.example.test/}"; [[ -f \$path ]] && code=200 ;;
esac
if [[ \$code == 200 && -n \$out && \$out != /dev/null ]]; then if [[ \$corrupt == 1 ]]; then { cat "\$path"; printf x; } > "\$out"; else cp "\$path" "\$out"; fi; fi
if [[ -n \$fmt ]]; then
  case \$fmt in *redirect_url*) printf '%s %s' "\$code" "\$redirect" ;; *) printf '%s' "\$code" ;; esac
fi
[[ \$code == 200 || \$f == 0 ]] || exit 22
EOF
printf '#!/bin/sh\nfor a; do last=$a; done\necho "-----a--------e------- $last"\n' > "$T/bin/lsattr"
printf '#!/bin/sh\nout=; while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out=$2; shift 2; else shift; fi; done\nprintf "aihub %%s\\n" "${GOARCH:-}" > "$out"\n' > "$T/bin/go"
chmod +x "$T/bin/"*
export PATH=$T/bin:$PATH

cat > "$T/dmgtools/dmg" <<'DF'
#!/bin/sh
cp "$2" "$3"
DF
cat > "$T/dmgtools/hfsplus" <<'DF'
#!/bin/sh
image=$2; for last; do :; done
tar -xf "$image" -C "$last"
DF
chmod +x "$T/dmgtools"/*
export PF_DMG_TOOLS=$T/dmgtools ELECTRON_BUILDER_7ZIP_PATH=$HERE/fake-7za.sh
info_plist() {
  cat <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.polyforge.client.dev</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
</dict></plist>
PLIST
}

make_host() {
  local dir=$1 v=$2 seed=$3 p os arch tmp f
  for p in linux-amd64 linux-arm64 darwin-arm64; do
    os=${p%-*}; arch=${p#*-}
    tmp=$(mktemp -d)
    printf '{"version":"%s","platform":"%s/%s","commit":"%s","minClient":"0.3.0-rc.5"}\n' \
      "$v" "$os" "$arch" "$(printf 'a%.0s' {1..40})" > "$tmp/.release.json"
    printf '%s\n' "$seed" > "$tmp/variant-$seed.txt"
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$tmp" \
      -cf "$dir/polyforge-host-$v-$p.tar" .release.json "variant-$seed.txt"
    rm -rf "$tmp"
    f=polyforge-host-$v-$p.tar
    (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"
    write_content_digest "$dir" "$f"
  done
}
make_linux() {
  local dir=$1 v=$2 seed=$3 tmp f
  f=Polyforge-$v-linux-amd64.tar.gz
  node "$HERE/asar-fixture.mjs" "$dir/app.asar" out/main/index.js "out/main/variant-$seed.js"
  tmp=$(mktemp -d); mkdir -p "$tmp/0.3.0-dev/resources"
  cp "$dir/app.asar" "$tmp/0.3.0-dev/resources/app.asar"
  tar -czf "$dir/$f" -C "$tmp" 0.3.0-dev
  rm -rf "$tmp" "$dir/app.asar"
  (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"
  write_content_digest "$dir" "$f"
}
make_windows() {
  local dir=$1 v=$2 seed=$3 tmp
  tmp=$(mktemp -d); mkdir "$tmp/resources"
  node "$HERE/asar-fixture.mjs" "$tmp/resources/app.asar" out/main/index.js "out/main/variant-$seed.js"
  printf '{"version":"%s"}\n' "$v" > "$tmp/resources/release.json"
  windows_input "$dir" "$v" "$tmp"
  rm -rf "$tmp"
}
make_mac() {
  local dir=$1 v=$2 seed=$3 tmp f
  f=Polyforge-$v-arm64.dmg
  node "$HERE/asar-fixture.mjs" "$dir/app.asar" out/main/index.js out/main/ssh-session-test.js
  tmp=$(mktemp -d); mkdir -p "$tmp/Polyforge Dev.app/Contents/Resources"
  info_plist > "$tmp/Polyforge Dev.app/Contents/Info.plist"
  cp "$dir/app.asar" "$tmp/Polyforge Dev.app/Contents/Resources/app.asar"
  printf '%s\n' "$seed" > "$tmp/Polyforge Dev.app/Contents/Resources/variant-$seed.txt"
  tar -cf "$dir/$f" -C "$tmp" "Polyforge Dev.app"
  rm -rf "$tmp" "$dir/app.asar"
  (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"
  write_content_digest "$dir" "$f"
}
make_android() {
  local dir=$1 v=$2 seed=$3 tmp apk snap cert code
  cert=$(printf 'c%.0s' {1..64})
  apk=polyforge-android-$v-arm64.apk
  snap=polyforge-android-$v-src.tar.gz
  tmp=$(mktemp -d)
  mkdir -p "$tmp/android/app" "$tmp/android/build/tsbridge" "$tmp/android/e2e"
  printf 'val minHost = "0.3.0-dev.26"\n' > "$tmp/android/app/build.gradle.kts"
  printf 'aar\n' > "$tmp/android/build/tsbridge/tsbridge.aar" && printf '{}\n' > "$tmp/android/build/tsbridge/licenses-go.json"
  printf 'seed=%s\n' "$seed" > "$tmp/android/variant.txt"
  printf '%s\n' "$cert" > "$tmp/android/cert.txt"
  printf 'import os, sys\nsys.exit(1) if os.path.exists(os.path.join(os.path.dirname(__file__), "fail-gate")) else print("PASS fake apk gate", sys.argv[-1])\n' > "$tmp/android/e2e/check_apk_hooks.py"
  [[ $seed != *gatefail* ]] || : > "$tmp/android/e2e/fail-gate"
  cat > "$tmp/android/gradlew" <<'GRADLEW'
#!/bin/bash
version=
for a; do case $a in -Ppf.devVersion=*) version=${a#-Ppf.devVersion=} ;; esac; done
seed=$(sed -n 's/^seed=//p' variant.txt); cert=$(cat cert.txt)
d=${version#*-dev.}; d=${d%.*}; n=${version##*.}
code=$(( 10#${d:2:6} * 100 + 10#$n ))
mkdir -p app/build/outputs/apk/debug
printf 'APKI\nversion=%s\npackage=dev.polyforge.android.dev\ncode=%s\nseed=%s\ncert=%s\n' "$version" "$code" "$seed" "$cert" > app/build/outputs/apk/debug/app-debug.apk
GRADLEW
  chmod +x "$tmp/android/gradlew"
  tar -czf "$dir/$snap" -C "$tmp" android
  rm -rf "$tmp"
  if [[ $v == *-dev.* ]]; then
    local d=${v#*-dev.} n=${v##*.}
    d=${d%.*}
    code=$(( 10#${d:2:6} * 100 + 10#$n ))
  else
    code=9
  fi
  printf 'APKI\nversion=%s\npackage=dev.polyforge.android.dev\ncode=%s\nseed=%s\ncert=%s\n' "$v" "$code" "$seed" "$cert" > "$dir/$apk"
  (cd "$dir" && sha256sum "$apk") > "$dir/$apk.sha256"
  write_content_digest "$dir" "$apk"
}
make_clients() {
  make_mac "$1" "$2" "$3"
  make_linux "$1" "$2" "$4"
  make_windows "$1" "$2" "$3"
}
make_input() {
  local dir=$1 v=$2 seed=${3:-base}
  rm -rf "$dir"; mkdir -p "$dir"
  make_host "$dir" "$v" "$seed"
  make_clients "$dir" "$v" "$seed" "$seed"
  make_android "$dir" "$v" "$seed"
}
make_aihub() {
  local src=$1 dir=$2 v=$3 seed=$4 tmp d f a files=("polyforge-aihub-deploy-$3.tar.gz" "polyforge-aihub-$3-arm64.tar.zst" "polyforge-aihub-$3-amd64.tar.zst" "polyforge-aihub-$3-arm64.json" "polyforge-aihub-$3-amd64.json")
  tmp=$(mktemp -d); mkdir -p "$tmp/sql/v0.3.17"
  printf '#!/bin/sh\n# --on-server\necho deploy\n' > "$tmp/deploy.sh"; printf 'services: {}\n' > "$tmp/docker-compose.yml"; printf 'v0.3.0-rc.5\n' > "$tmp/released-versions"; printf 'select 1; -- %s\n' "$seed" > "$tmp/sql/v0.3.17/upgrade.sql"
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$dir/${files[0]}" -C "$tmp" . && rm -rf "$tmp"
  for a in arm64 amd64; do printf 'archive %s %s\n' "$seed" "$a" > "$dir/polyforge-aihub-$v-$a.tar.zst"; jq -n --arg p "linux/$a" --arg i "sha256:$(printf 'a%.0s' {1..64})" --arg d "sha256:$(printf 'b%.0s' {1..64})" --arg x "$(printf 'c%.0s' {1..64})" '{platform:$p,imageId:$i,manifestDigest:$d,aihub:{sha256:$x}}' > "$dir/polyforge-aihub-$v-$a.json"; done
  for f in "${files[@]}"; do (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"; done
  d=$(node "$KITDIR/lib/content-digest.mjs" aihub "$dir/${files[0]}" --source "$src")
  for f in "${files[@]}"; do printf '%s  %s\n' "$d" "$f" > "$dir/$f.content-digest"; done
}
dev_release_in() { local repo=$1; shift; env HOME="$T/home" RELEASE_SESSIONS="$T/sessions" RELEASE_RAW="$T/raw" RELEASE_RUN_LOCK="$T/run.lock" RELEASE_STATE_DIR="$T/state" RELEASE_HEAVY_LOCK="$T/heavy.lock" DIST_MAX_DISK_PCT=101 RUN_DIR="${RUN_DIR:-}" bash "$repo/tools/release/dev-release.sh" dev-publish "$@"; }
dev_release() { dev_release_in "$REPO" "$@"; }
dev_release_corrupt() { FAKE_CURL_CORRUPT=1 dev_release_in "$@"; }
dev_resume_in() { local repo=$1 run=$2; shift 2; RUN_DIR="$run" dev_release_in "$repo" "$@"; }
prints() {
  local out=$1 ship=$2 held=$3; shift 3
  dev_release "$@" > "$out" 2>&1 || { tail -n 12 "$out"; return 1; }
  [[ $(grep '这次发：' "$out") == "这次发：$ship" && $(grep '有变化、这次不发：' "$out") == "有变化、这次不发：$held" ]]
}
today=$(date -u +%Y%m%d)
all_apps=mac,linux-client,windows-client,android
v1=0.3.0-dev.$today.1
v2=0.3.0-dev.$today.2
make_input "$T/in1" "$v1" seed1
make_input "$T/in2" "$v2" seed2

B=$T/bad-in; make_input "$B" "$v1"; rm "$B/Polyforge-$v1-arm64.dmg.sha256"
rc_is 'dev-publish：缺 .sha256 → 失败' 1 dev_release --from "$B"
B=$T/bad-in2; make_input "$B" "$v1"; printf '%064d  Polyforge-%s-arm64.dmg\n' 0 "$v1" > "$B/Polyforge-$v1-arm64.dmg.sha256"
rc_is 'dev-publish：.sha256 摘要不符 → 失败' 1 dev_release --from "$B"
B=$T/bad-in3; make_input "$B" "$v1"; printf 'garbage\n' > "$B/Polyforge-$v1-linux-amd64.tar.gz.sha256"
rc_is 'dev-publish：.sha256 格式不对 → 失败' 1 dev_release --from "$B"
B=$T/bad-inmix; make_input "$B" "$v1"; cp "$T/in2/Polyforge-$v2-arm64.dmg" "$B/"; cp "$T/in2/Polyforge-$v2-arm64.dmg.sha256" "$B/"
rc_is 'dev-publish：五件版本不一致 → 失败' 1 dev_release --from "$B"
B=$T/bad-intern; make_input "$B" 0.3.0-rc.6
rc_is 'dev-publish：输入版本不是开发版本 → 失败' 1 dev_release --from "$B"
rc_is 'dev-publish：不接受 --version' 1 dev_release --from "$T/in1" --version "$v1"
rc_is 'dev-publish：不接受 --channel' 1 dev_release --from "$T/in1" --channel dev
rc_is 'dev-publish：不接受 --min-client' 1 dev_release --from "$T/in1" --min-client 0.3.0-rc.5
ok '被拒的 dev-publish 没有上线' bash -c '[[ ! -e "$1/dl/channels/dev" ]]' _ "$VMROOT"
B=$T/bad-cd-missing; make_input "$B" "$v1"; rm "$B/Polyforge-$v1-arm64.dmg.content-digest"
before=$(find "$T/sessions" -mindepth 1 -maxdepth 1 | wc -l)
blocked 'dev-publish：缺 .content-digest → 拒绝' '缺少 Polyforge-.*\.dmg\.content-digest' dev_release --from "$B"
ok '缺 .content-digest 的拒绝不建运行目录' test "$(find "$T/sessions" -mindepth 1 -maxdepth 1 | wc -l)" = "$before"
B=$T/bad-cd-format; make_input "$B" "$v1"; printf 'garbage\n' > "$B/polyforge-host-$v1-linux-amd64.tar.content-digest"
blocked 'dev-publish：.content-digest 格式不对 → 拒绝' 'content-digest 格式不对' dev_release --from "$B"
B=$T/bad-cd-lines; make_input "$B" "$v1"; printf '%s  x\n%s  y\n' "$(printf 'a%.0s' {1..64})" "$(printf 'b%.0s' {1..64})" > "$B/Polyforge-$v1-linux-amd64.tar.gz.content-digest"
blocked 'dev-publish：.content-digest 不是单行 → 拒绝' 'content-digest 必须恰好一行' dev_release --from "$B"
B=$T/bad-cd-stale; make_input "$B" "$v1"; printf '%064d  Polyforge-%s-linux-amd64.tar.gz\n' 0 "$v1" > "$B/Polyforge-$v1-linux-amd64.tar.gz.content-digest"
blocked 'dev-publish：侧车与重算的内容摘要不符 → 拒绝（不只看侧车）' '侧车过期' dev_release --from "$B"
B=$T/bad-snap; make_input "$B" "$v1"; rm "$B/polyforge-android-$v1-src.tar.gz"
blocked 'dev-publish：缺安卓源码快照 → 拒绝' "缺少 polyforge-android-.*-src\\.tar\\.gz" dev_release --from "$B"
B=$T/bad-apk-cd; make_input "$B" "$v1"; printf '%064d  polyforge-android-%s-arm64.apk\n' 0 "$v1" > "$B/polyforge-android-$v1-arm64.apk.content-digest"
blocked 'dev-publish：安卓 APK 侧车过期 → 拒绝（从快照与证书重算）' '侧车过期' dev_release --from "$B"

ok 'dev-publish dry-run：列出签名/build、安卓同源重建与固定跳过 Redroid 的原因，不建运行目录' bash -c '
  before=$(find "$2/sessions" -mindepth 1 -maxdepth 1 | wc -l)
  out=$(env HOME="$2/home" RELEASE_SESSIONS="$2/sessions" RELEASE_RAW="$2/raw" RELEASE_RUN_LOCK="$2/run.lock" \
    RELEASE_STATE_DIR="$2/state" DIST_MAX_DISK_PCT=101 bash "$1/dev-release.sh" dev-publish --from "$2/in1" --apps mac,linux-client,windows-client,android --dry-run 2>&1)
  rc=$?
  [[ $rc == 0 && $out == *"native-envelope.mjs sign"*"--channel dev "*"--min-client 0.3.0-rc.5 "* &&
     $out == *"same-source-arm64"* && $out == *"本机无 binder/KVM"* && $out == *"Windows 客户端 "*"-windows-amd64.exe 随本次上传"* &&
     $out == *"stage.mjs build"* && $out != *"--site-builder"* && $out == *"$3"* ]] &&
  (( $(find "$2/sessions" -mindepth 1 -maxdepth 1 | wc -l) == before ))' _ "$KITDIR" "$T" "$v1"

ok 'dev-publish v1：stage → rehearse → publish-vm → prune-vm；线上没有的 Windows 系列没点名，只列在「这次不发」里' \
  prints "$T/apps.out" 'native-host mac linux-client android' 'windows-client（要带上就加 --apps mac,linux-client,android,windows-client）' --from "$T/in1" --apps mac,linux-client,android
ok 'v1：不建 Windows 系列的目录和 latest' test ! -e "$VMROOT/dl/channels/dev/windows-client" -a ! -e "$VMROOT/latest/dev/windows-client"
R1=$(for d in "$T/sessions"/*-286-dev-"$today"-1-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
ok 'v1：运行目录名、计划四步全 0、无 handoff、无发布状态' bash -c '
  [[ -n $1 && $(awk -F "\t" "!/^#/ { print \$1 }" "$1/steps.tsv" | paste -sd " ") == "stage rehearse publish-vm prune-vm" ]] &&
  [[ $(awk -F "\t" "!/^#/ && \$2 != 0" "$1/steps.tsv" | wc -l) == 0 ]] &&
  [[ ! -e $1/handoff.md && ! -e $2/state/last-release.env && ! -e $2/state/releases.tsv ]] &&
  grep -qx "MODE=dev-publish" "$1/release.env" && grep -qx "VERSION=$3" "$1/release.env"' _ "$R1" "$T" "$v1"
ok 'v1：三个平台的 native-host 信封（channel dev、minClient 来自 tar）与 tar、DMG、Linux tar.gz 上线' bash -c '
  for p in linux-amd64 linux-arm64 darwin-arm64; do
    d=$1/dl/channels/dev/bundle/$p/$3
    test -f "$d/polyforge-host-$3-$p.tar" && test -f "$1/dl/channels/dev/bundle/$p/manifest-$3.json" || exit 1
    python3 -I -c "import base64,json,re,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"channel\"]==\"dev\" and p[\"version\"]==sys.argv[2] and p[\"kind\"]==\"native-host\" and p[\"minClient\"]==\"0.3.0-rc.5\" and re.fullmatch(r\"[0-9a-f]{64}\", p[\"contentDigest\"])" "$1/dl/channels/dev/bundle/$p/manifest-$3.json" "$3" || exit 1
  done
  test -f "$1/dl/channels/dev/mac/Polyforge-$3-arm64.dmg" &&
  test -f "$1/dl/channels/dev/linux-client/linux-amd64/Polyforge-$3-linux-amd64.tar.gz" &&
  ls "$1/dl/channels/dev/android/polyforge-android-$3+"*.apk > /dev/null' _ "$VMROOT" "$T" "$v1"
ok 'v1：android 信封（channel dev、versionName/versionCode、contentDigest、debug 签名）与 APK 上线' bash -c '
  python3 -I - "$1" "$2" "$3" "$4" <<"PY"
import base64, json, re, sys
root, v, digest, min_host = sys.argv[1:]
p = json.loads(base64.b64decode(json.load(open(f"{root}/dl/channels/dev/android/manifest-{v}.json"))["payload"]))
assert p["kind"] == "android-apk" and p["channel"] == "dev" and p["version"] == v and p["contentDigest"] == digest
assert p["versionName"] == v and p["signing"] == "debug" and p["minHost"] == min_host
assert re.fullmatch(r"polyforge-android-" + re.escape(v) + r"\+[0-9]+-arm64\.apk", p["file"])
PY' _ "$VMROOT" "$v1" "$(cut -d' ' -f1 "$T/in1/polyforge-android-$v1-arm64.apk.content-digest")" 0.3.0-dev.26
ok 'v1：dev-publish 的 stage 日志有固定跳过 Redroid 的原因行，APK 安全门已运行' bash -c '
  log="$1/raw/$(basename "$2")/steps/01-stage.log"
  grep -q "本机无 binder/KVM" "$log" && grep -q "PASS fake apk gate" "$log"' _ "$T" "$R1"
ok 'v1：mac 信封只含 DMG（file=dmg，无 dmg/zip 字段）；Linux 信封 platform linux/amd64；index 是 dev' bash -c '
  python3 -I - "$1" "$2" <<"PY"
import base64, json, sys
root, v = sys.argv[1], sys.argv[2]
def payload(path):
    return json.loads(base64.b64decode(json.load(open(path))["payload"]))
mac = payload(f"{root}/dl/channels/dev/mac/manifest-{v}.json")
assert mac["kind"] == "mac-app" and mac["channel"] == "dev" and mac["version"] == v
assert mac["file"] == f"Polyforge-{v}-arm64.dmg" and "dmg" not in mac and "zip" not in json.dumps(mac)
assert len(mac["contentDigest"]) == 64
lin = payload(f"{root}/dl/channels/dev/linux-client/linux-amd64/manifest-{v}.json")
assert lin["kind"] == "linux-client" and lin["platform"] == "linux/amd64" and lin["file"] == f"Polyforge-{v}-linux-amd64.tar.gz"
assert len(lin["contentDigest"]) == 64
idx = payload(f"{root}/dl/channels/dev/index.json")
assert idx["channel"] == "dev" and idx["version"] == v and "contentDigest" not in idx
PY' _ "$VMROOT" "$v1"
ok 'v1：site 只有 install-mac-dev.sh，钉住 dev 信封字段、公钥与 minMacOS' bash -c '
  [[ $(cd "$1/site" && find . -type f | sort) == ./install-mac-dev.sh ]] || exit 1
  s=$1/site/install-mac-dev.sh
  grep -q "^PF_VERSION=.$2.$" "$s" && grep -q "^PF_FILE=.Polyforge-$2-arm64.dmg.$" "$s" &&
  grep -q "^PF_CHANNEL=.dev.$" "$s" && grep -q "^PF_MIN_MACOS=.13.0.$" "$s" &&
  grep -q "Polyforge Dev.app" "$s" && grep -q "BEGIN PUBLIC KEY" "$s" &&
  python3 -I -c "import base64,json,sys; e=json.load(open(sys.argv[1])); print(e[\"key\"])" "$1/dl/channels/dev/mac/manifest-$2.json" > "$3/got-key" &&
  grep -q "^PF_KEY_ID=.$(cat "$3/got-key").$" "$s"' _ "$VMROOT" "$v1" "$T"
ok 'v1：latest 别名（VM 与镜像目录）指向 DMG 与 Linux 客户端；无 latest.dmg' bash -c '
  [[ $(cat "$1/latest/dev/mac") == "Polyforge-$3-arm64.dmg" &&
     $(cat "$4/latest/dev/mac") == "Polyforge-$3-arm64.dmg" &&
     $(cat "$1/latest/dev/linux-client/linux-amd64") == "Polyforge-$3-linux-amd64.tar.gz" &&
     ! -e "$1/latest/dev/mac.dmg" ]] &&
  grep -qx "latest ok   .*/channels/dev/mac/latest → .*/channels/dev/mac/Polyforge-$3-arm64.dmg" "$5/channel/post-check.txt"' _ "$VMROOT" "$MIRROR" "$v1" "$MIRROR/root" "$R1"
ok 'v1：VM 与镜像目录一致，快照存在' bash -c '
  diff <(cd "$1/dl" && find . -type f -exec sha256sum {} + | sort) <(cd "$2/dl" && find . -type f -exec sha256sum {} + | sort) &&
  ls "$3/snapshots/"*.json > /dev/null' _ "$VMROOT" "$MIRROR/root" "$MIRROR"

ok 'dev-publish v2：跑到 publish-vm（版本已进频道）' dev_release --from "$T/in2" --apps "$all_apps" --until publish-vm
R2=$(find "$T/sessions" -mindepth 1 -maxdepth 1 -name "*-286-dev-$today-2-*" | sort | tail -n 1)
ok 'v2：publish-vm 后没跑 prune-vm' bash -c '[[ $(awk -F "\t" "!/^#/ { print \$1 }" "$1/steps.tsv" | paste -sd " ") == "stage rehearse publish-vm" ]]' _ "$R2"
ok 'v2：第一次点名 windows-client：信封 platform windows/amd64、带 contentDigest，latest 指向安装程序，公网检查过' bash -c '
  jq -e --arg v "$2" --arg d "$3" ".payload | @base64d | fromjson | .kind == \"windows-client\" and .platform == \"windows/amd64\" and
    .version == \$v and .file == \"Polyforge-\(\$v)-windows-amd64.exe\" and .contentDigest == \$d" "$1/dl/channels/dev/windows-client/windows-amd64/manifest.json" &&
  cmp "$4" "$1/dl/channels/dev/windows-client/windows-amd64/Polyforge-$2-windows-amd64.exe" &&
  grep -q "^latest ok .*/windows-client/windows-amd64/latest → .*-windows-amd64.exe" "$5/channel/post-check.txt"' \
  _ "$VMROOT" "$v2" "$(cut -d' ' -f1 "$T/in2/Polyforge-$v2-windows-amd64.exe.content-digest")" "$T/in2/Polyforge-$v2-windows-amd64.exe" "$R2"
ok_resume() { local n=$1; shift; if ( RUN_DIR="$R2" "$@" ) > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$n"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
ok_resume 'v2：publish-vm 后版本已在频道里，--resume prune-vm 跳过比频道新的检查' dev_release --resume prune-vm
ok 'v2：运行目录、指针与别名为 v2，v1 文件仍保留，发布状态仍未写' bash -c '
  [[ -n $1 && $(awk -F "\t" "!/^#/ && \$2 != 0" "$1/steps.tsv" | wc -l) == 0 ]] && grep -qx "VERSION=$3" "$1/release.env" &&
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$2/dl/channels/dev/mac/manifest.json" "$3" &&
  [[ $(cat "$2/latest/dev/mac") == "Polyforge-$3-arm64.dmg" ]] &&
  test -f "$2/dl/channels/dev/mac/Polyforge-$4-arm64.dmg" &&
  [[ ! -e $5/state/last-release.env && ! -e $5/state/releases.tsv ]]' _ "$R2" "$VMROOT" "$v2" "$v1" "$T"

rc_is 'dev-publish：v1 不比频道现有的 v2 新 → 失败' 1 dev_release --from "$T/in1"
ok '频道已有的版本每个只列一次（每个要起几次 node 来比）' bash -c '
  . "$1/lib/common.sh"
  versions=$(dev_channel_versions "$2")
  grep -qx "$3" <<< "$versions" && [[ -z $(sort <<< "$versions" | uniq -d) ]]' _ "$KITDIR" "$VMROOT" "$v2"
B=$T/bad-in4; v3=0.3.0-dev.$today.3; make_input "$B" "$v3"; rm "$B/polyforge-host-$v3-darwin-arm64.tar"
rc_is 'dev-publish：输入缺一件 → 失败' 1 dev_release --from "$B"
ok '失败后 VM 的 dev 指针仍是 v2，发布状态仍未写' bash -c '
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$1/dl/channels/dev/mac/manifest.json" "$2" &&
  [[ ! -e $3/state/last-release.env && ! -e $3/state/releases.tsv ]]' _ "$VMROOT" "$v2" "$T"

B=$T/bad-node-mac; make_input "$B" "$v3"; repack_file "$B" "$v3" mac out/main/index.js out/main/chunks/sshcrypto-CA0Cccz8.node
blocked '客户端检查：Mac ASAR 含 .node → 拒绝并指出路径' 'FAIL mac .*app\.asar.*out/main/chunks/sshcrypto-CA0Cccz8\.node' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-node-windows; make_input "$B" "$v3"; repack_file "$B" "$v3" windows out/main/index.js out/main/chunks/sshcrypto-CA0Cccz8.node
blocked '客户端检查：Windows ASAR 含 .node → 拒绝并指出路径' 'FAIL windows .*app\.asar.*out/main/chunks/sshcrypto-CA0Cccz8\.node' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-node-linux; make_input "$B" "$v3"; repack_file "$B" "$v3" linux out/main/index.js out/main/chunks/sshcrypto-CA0Cccz8.node
blocked '客户端检查：Linux ASAR 含 .node → 拒绝并指出路径' 'FAIL linux .*app\.asar.*out/main/chunks/sshcrypto-CA0Cccz8\.node' dev_release --from "$B" --apps "$all_apps"
ln -s "$KITDIR" "$T/kit-link"
blocked '客户端检查：经目录软链接调用坏包仍拒绝' 'FAIL linux .*sshcrypto-CA0Cccz8\.node' node "$T/kit-link/lib/client-package-check.mjs" "$B/Polyforge-$v3-linux-amd64.tar.gz"
B=$T/bad-unpacked; make_input "$B" "$v3"; TMPU=$(mktemp -d); tar -xzf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPU"
mkdir -p "$TMPU/0.3.0-dev/resources/app.asar.unpacked"; : > "$TMPU/0.3.0-dev/resources/app.asar.unpacked/optional.node"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPU" 0.3.0-dev; rm -rf "$TMPU"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
write_content_digest "$B" "Polyforge-$v3-linux-amd64.tar.gz"
blocked '客户端检查：外层 unpacked 含 .node → 拒绝并指出路径' 'FAIL linux .*resources/app\.asar\.unpacked/optional\.node' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-asar; make_input "$B" "$v3"; TMPC=$(mktemp -d); mkdir -p "$TMPC/0.3.0-dev/resources"; printf 'not an asar\n' > "$TMPC/0.3.0-dev/resources/app.asar"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPC" 0.3.0-dev; rm -rf "$TMPC"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
write_content_digest "$B" "Polyforge-$v3-linux-amd64.tar.gz"
blocked '客户端检查：app.asar 不可读 → 拒绝' 'FAIL linux .*unreadable app\.asar' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-truncated; make_input "$B" "$v3"; TRUNCATE=1 repack_file "$B" "$v3" linux out/main/index.js out/main/ssh-session-test.js
blocked '客户端检查：app.asar 正文被截断 → 拒绝' 'FAIL linux .*invalid app\.asar file range out/main/index\.js' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-missing; make_input "$B" "$v3"; TMPM=$(mktemp -d); mkdir -p "$TMPM/0.3.0-dev/resources"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPM" 0.3.0-dev; rm -rf "$TMPM"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
write_content_digest "$B" "Polyforge-$v3-linux-amd64.tar.gz"
blocked '客户端检查：缺 app.asar → 拒绝' 'FAIL linux .*missing app\.asar' dev_release --from "$B" --apps "$all_apps"
ok '被拒的客户端包没有上线（dev 指针仍是 v2）' bash -c '
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$1/dl/channels/dev/mac/manifest.json" "$2" &&
  [[ ! -e $3/state/last-release.env && ! -e $3/state/releases.tsv ]]' _ "$VMROOT" "$v2" "$T"

MIRROR_ROOT=$MIRROR/root
make_input "$T/same" "$v3" seed2
before=$(find "$T/sessions" -mindepth 1 -maxdepth 1 | wc -l)
blocked 'dev-publish：全部系列内容未变 → 拒绝' '内容没有变化' dev_release --from "$T/same"
blocked 'dev-publish --dry-run：全部系列内容未变 → 拒绝' '内容没有变化' dev_release --from "$T/same" --dry-run
ok '内容未变的真实与 dry-run 拒绝不建运行目录、不改线上' bash -c '
  [[ $(find "$1/sessions" -mindepth 1 -maxdepth 1 | wc -l) == "$2" ]] &&
  [[ $(jq -r .payload "$3/dl/channels/dev/mac/manifest.json" | base64 -d | jq -r .version) == "$4" ]]' _ "$T" "$before" "$VMROOT" "$v2"
B=$T/same-stale; make_input "$B" "$v3" seed2
printf '%064d  Polyforge-%s-linux-amd64.tar.gz\n' 0 "$v3" > "$B/Polyforge-$v3-linux-amd64.tar.gz.content-digest"
stale_out=$(dev_release --from "$B" 2>&1); stale_rc=$?
ok '全部内容未变但侧车过期 → 报侧车过期而非无变化' bash -c '[[ $1 == 1 && $2 == *"侧车过期"* && $2 != *"内容没有变化"* ]]' _ "$stale_rc" "$stale_out"
stale_dry=$(dev_release --from "$B" --dry-run 2>&1); stale_dry_rc=$?
ok 'dry-run 同样先重算侧车：过期报侧车过期而非无变化' bash -c '[[ $1 == 1 && $2 == *"侧车过期"* && $2 != *"内容没有变化"* ]]' _ "$stale_dry_rc" "$stale_dry"

v4=0.3.0-dev.$today.4
make_input "$T/in4" "$v4" seed2
make_host "$T/in4" "$v4" host4
dry_host=$(env HOME="$T/home" RELEASE_SESSIONS="$T/sessions" RELEASE_RAW="$T/raw" RELEASE_RUN_LOCK="$T/run.lock" \
  RELEASE_STATE_DIR="$T/state" RELEASE_HEAVY_LOCK="$T/heavy.lock" DIST_MAX_DISK_PCT=101 \
  bash "$KITDIR/dev-release.sh" dev-publish --from "$T/in4" --dry-run 2>&1); dry_host_rc=$?
ok 'host-only dry-run：只列主机签名与 digest，不列 Mac 渲染' bash -c '
  [[ $1 == 0 && $2 == *"这次发：native-host"*"有变化、这次不发：无"* && $2 == *"native-envelope.mjs sign"*"--content-digest "* &&
     $2 != *"render-dev-installer.mjs"* && $2 != *"Linux 客户端"* ]]' _ "$dry_host_rc" "$dry_host"
install_sha=$(sha256sum "$VMROOT/site/install-mac-dev.sh" | cut -d' ' -f1)
ok 'host-only v4：只发主机三平台' dev_release --from "$T/in4"
R4=$(for d in "$T/sessions"/*-286-dev-"$today"-4-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
ok 'host-only v4：主机指针到 v4，Mac/Linux 指针与 latest 留在 v2，install-mac-dev.sh 不动，index 只更新主机 live' bash -c '
  for p in linux-amd64 linux-arm64 darwin-arm64; do
    f=$1/dl/channels/dev/bundle/$p/manifest.json
    [[ $(jq -r .payload "$f" | base64 -d | jq -r .version) == "$3" ]] || exit 1
  done
  [[ $(jq -r .payload "$1/dl/channels/dev/mac/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/linux-client/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(cat "$1/latest/dev/mac") == "Polyforge-$4-arm64.dmg" ]] &&
  [[ $(cat "$1/latest/dev/linux-client/linux-amd64") == "Polyforge-$4-linux-amd64.tar.gz" ]] &&
  [[ $(sha256sum "$1/site/install-mac-dev.sh" | cut -d" " -f1) == "$5" ]] &&
  test -f "$1/dl/channels/dev/mac/Polyforge-$4-arm64.dmg" &&
  jq -e --arg v "$3" --arg old "$4" \
    ".version == \$v and .live[\"bundle/linux-amd64\"] == \$v and .live[\"bundle/linux-arm64\"] == \$v and
     .live[\"bundle/darwin-arm64\"] == \$v and .live.mac == \$old and .live[\"linux-client/linux-amd64\"] == \$old" \
    "$6/plan.json" > /dev/null &&
  jq -e --arg v "$3" --arg old "$4" \
    "(.pointers | keys | all(startswith(\"dl/channels/dev/bundle/\") or . == \"dl/channels/dev/index.json\")) and
     (.files | keys | all(startswith(\"dl/channels/dev/bundle/\")))" "$6/plan.json" > /dev/null &&
  jq -r .payload "$1/dl/channels/dev/index.json" | base64 -d |
    jq -e --arg v "$3" --arg old "$4" \
      ".version == \$v and .live[\"bundle/linux-amd64\"] == \$v and .live.mac == \$old and .live[\"linux-client/linux-amd64\"] == \$old" > /dev/null' \
  _ "$VMROOT" "$R4" "$v4" "$v2" "$install_sha" "$R4/channel"
ok 'host-only v4：公网检查只请求实际发布的主机系列与 index' bash -c '
  p=$1/channel/post-check.txt
  grep -q "/channels/dev/bundle/linux-amd64/" "$p" &&
  ! grep -q "/channels/dev/mac/" "$p" && ! grep -q "/channels/dev/linux-client/" "$p"' _ "$R4"

v5=0.3.0-dev.$today.5
make_input "$T/in5" "$v5" seed2
make_host "$T/in5" "$v5" host4
make_mac "$T/in5" "$v5" mac5
ok 'mac-only v5：只发 Mac 应用与 install-mac-dev.sh' dev_release --from "$T/in5" --apps "$all_apps"
R5=$(for d in "$T/sessions"/*-286-dev-"$today"-5-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
ok 'mac-only v5：Mac 到 v5、主机留 v4、Linux 留 v2；install-mac-dev.sh 随 mac 更新；只上传 mac 与安装脚本' bash -c '
  mac=$1/dl/channels/dev/mac/manifest.json
  [[ $(jq -r .payload "$mac" | base64 -d | jq -r .version) == "$3" ]] &&
  [[ $(jq -r .payload "$mac" | base64 -d | jq -r ".contentDigest | length") == 64 ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/bundle/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/linux-client/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$5" ]] &&
  [[ $(cat "$1/latest/dev/mac") == "Polyforge-$3-arm64.dmg" ]] &&
  grep -q "^PF_VERSION=.$(printf '%s' "$3").$" "$1/site/install-mac-dev.sh" &&
  test -f "$1/dl/channels/dev/mac/Polyforge-$5-arm64.dmg" &&
  jq -e --arg v "$3" --arg h "$4" --arg l "$5" \
    ".live.mac == \$v and .live[\"bundle/linux-amd64\"] == \$h and .live[\"linux-client/linux-amd64\"] == \$l" "$2/channel/plan.json" > /dev/null &&
  jq -e --arg v "$3" \
    "(.pointers | keys | all(startswith(\"dl/channels/dev/mac/\") or . == \"dl/channels/dev/index.json\" or . == \"site/install-mac-dev.sh\")) and
     (.files | keys | all(startswith(\"dl/channels/dev/mac/\")))" "$2/channel/plan.json" > /dev/null &&
  ! jq -e ".pointers | has(\"dl/channels/dev/bundle/linux-amd64/manifest.json\")" "$2/channel/plan.json" > /dev/null &&
  grep -q "/channels/dev/mac/" "$2/channel/post-check.txt" && grep -q "install-mac-dev.sh" "$2/channel/post-check.txt" &&
  ! grep -q "/channels/dev/bundle/" "$2/channel/post-check.txt" && ! grep -q "/channels/dev/linux-client/" "$2/channel/post-check.txt"' \
  _ "$VMROOT" "$R5" "$v5" "$v4" "$v2"

v6=0.3.0-dev.$today.6
make_input "$T/in6" "$v6" seed2
make_host "$T/in6" "$v6" host4
make_mac "$T/in6" "$v6" mac5
make_linux "$T/in6" "$v6" linux6
install_sha5=$(sha256sum "$VMROOT/site/install-mac-dev.sh" | cut -d' ' -f1)
ok 'linux-only v6：只发 Linux 客户端' dev_release --from "$T/in6" --apps "$all_apps"
R6=$(for d in "$T/sessions"/*-286-dev-"$today"-6-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
ok 'linux-only v6：Linux 到 v6、主机留 v4、Mac 留 v5；install-mac-dev.sh 不再重渲染；只上传 Linux' bash -c '
  lin=$1/dl/channels/dev/linux-client/linux-amd64/manifest.json
  [[ $(jq -r .payload "$lin" | base64 -d | jq -r .version) == "$3" ]] &&
  [[ $(jq -r .payload "$lin" | base64 -d | jq -r ".contentDigest | length") == 64 ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/bundle/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/mac/manifest.json" | base64 -d | jq -r .version) == "$5" ]] &&
  [[ $(cat "$1/latest/dev/linux-client/linux-amd64") == "Polyforge-$3-linux-amd64.tar.gz" ]] &&
  [[ $(sha256sum "$1/site/install-mac-dev.sh" | cut -d" " -f1) == "$6" ]] &&
  test -f "$1/dl/channels/dev/linux-client/linux-amd64/Polyforge-$7-linux-amd64.tar.gz" &&
  jq -e --arg v "$3" --arg h "$4" --arg m "$5" \
    ".live[\"linux-client/linux-amd64\"] == \$v and .live[\"bundle/linux-amd64\"] == \$h and .live.mac == \$m" "$2/channel/plan.json" > /dev/null &&
  jq -e --arg v "$3" \
    "(.pointers | keys | all(startswith(\"dl/channels/dev/linux-client/\") or . == \"dl/channels/dev/index.json\")) and
     (.files | keys | all(startswith(\"dl/channels/dev/linux-client/\")))" "$2/channel/plan.json" > /dev/null &&
  ! grep -q "install-mac-dev.sh" "$2/channel/post-check.txt" &&
  ! grep -q "/channels/dev/bundle/" "$2/channel/post-check.txt" &&
  ! grep -q "/channels/dev/mac/" "$2/channel/post-check.txt"' \
  _ "$VMROOT" "$R6" "$v6" "$v4" "$v5" "$install_sha5" "$v2"

v7=0.3.0-dev.$today.7
oldrun=20261221T000000Z-dev-0-3-0-dev-20261221-7
old=$T/oldrun
mkdir -p "$old/files/dl/channels/dev/mac"
src_dmg=$VMROOT/dl/channels/dev/mac/Polyforge-$v5-arm64.dmg
cp "$src_dmg" "$old/files/dl/channels/dev/mac/Polyforge-$v7-arm64.dmg"
dmg_sha=$(sha256sum "$old/files/dl/channels/dev/mac/Polyforge-$v7-arm64.dmg" | cut -d' ' -f1)
dmg_size=$(stat -c %s "$old/files/dl/channels/dev/mac/Polyforge-$v7-arm64.dmg")
jq -n --arg v "$v7" --arg f "Polyforge-$v7-arm64.dmg" --arg s "$dmg_sha" --argjson n "$dmg_size" \
  '{schema: 2, kind: "mac-app", channel: "dev", version: $v, published: "2026-12-21T00:00:00Z",
    arch: "arm64", minMacOS: "13.0", signing: "adhoc", file: $f, size: $n, sha256: $s}' > "$T/old-mac-payload.json"
node "$KITDIR/lib/envelope.mjs" sign --name dev "$T/old-mac-payload.json" "$old/files/dl/channels/dev/mac/manifest.json" < "$T/key.pem" > /dev/null
cp "$old/files/dl/channels/dev/mac/manifest.json" "$old/files/dl/channels/dev/mac/manifest-$v7.json"
(cd "$old/files" && for rel in dl/channels/dev/mac/Polyforge-$v7-arm64.dmg dl/channels/dev/mac/manifest-$v7.json dl/channels/dev/mac/manifest.json; do
  printf '%s\t%s\t%s\n' "$rel" "$(sha256sum "$rel" | cut -d' ' -f1)" "$(stat -c %s "$rel")"
done) | jq -R -s --arg run "$oldrun" --arg v "$v7" \
  'split("\n") | map(select(length > 0) | split("\t") | {path: .[0], sha256: .[1], size: (.[2] | tonumber)}) |
   {schema: 1, run: $run, channel: "dev", version: $v, items: .}' > "$old/PROMOTE.json"
for root in "$VMROOT" "$MIRROR_ROOT"; do
  mkdir -p "$root/incoming"
  rm -rf "$root/incoming/$oldrun"
  cp -a "$old" "$root/incoming/$oldrun"
  PF_CHANNEL_ROOT=$root python3 -I "$KITDIR/vm/files/pf-channel" promote "$oldrun" --confirm "$v7" > /dev/null || exit 1
done
ok '旧线上数据：手动发布的 Mac 信封没有 contentDigest' bash -c '
  jq -e ".payload | @base64d | fromjson | has(\"contentDigest\") | not" "$1/dl/channels/dev/mac/manifest.json" > /dev/null' _ "$MIRROR_ROOT"
v8=0.3.0-dev.$today.8
make_input "$T/in8" "$v8" seed2
make_host "$T/in8" "$v8" host4
make_mac "$T/in8" "$v8" mac5
make_linux "$T/in8" "$v8" linux6
ok 'live 缺 contentDigest 视为有变化：内容与线上相同也只补发 Mac 系列' dev_release --from "$T/in8" --apps "$all_apps"
R8=$(for d in "$T/sessions"/*-286-dev-"$today"-8-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
v8_digest=$(cut -d' ' -f1 "$T/in8/Polyforge-$v8-arm64.dmg.content-digest")
ok 'live 缺 digest：Mac 到 v8 且带 contentDigest，主机留 v4、Linux 留 v6，只上传 Mac 与安装脚本' bash -c '
  mac=$1/dl/channels/dev/mac/manifest.json
  [[ $(jq -r .payload "$mac" | base64 -d | jq -r .version) == "$3" ]] &&
  [[ $(jq -r .payload "$mac" | base64 -d | jq -r .contentDigest) == "$6" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/bundle/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/linux-client/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$5" ]] &&
  grep -q "^PF_VERSION=.$(printf '%s' "$3").$" "$1/site/install-mac-dev.sh" &&
  jq -e --arg v "$3" --arg h "$4" --arg l "$5" \
    ".live.mac == \$v and .live[\"bundle/linux-amd64\"] == \$h and .live[\"linux-client/linux-amd64\"] == \$l" "$2/channel/plan.json" > /dev/null &&
  jq -e --arg v "$3" \
    "(.pointers | keys | all(startswith(\"dl/channels/dev/mac/\") or . == \"dl/channels/dev/index.json\" or . == \"site/install-mac-dev.sh\")) and
     (.files | keys | all(startswith(\"dl/channels/dev/mac/\")))" "$2/channel/plan.json" > /dev/null' _ "$VMROOT" "$R8" "$v8" "$v4" "$v6" "$v8_digest"

v9=0.3.0-dev.$today.9
make_input "$T/in9" "$v9" seed2
make_host "$T/in9" "$v9" host4
make_mac "$T/in9" "$v9" mac5
make_linux "$T/in9" "$v9" linux6
make_android "$T/in9" "$v9" seed9
install_sha8=$(sha256sum "$VMROOT/site/install-mac-dev.sh" | cut -d' ' -f1)
ok 'android-only v9：只发安卓系列，不碰 install-mac-dev.sh' dev_release --from "$T/in9" --apps "$all_apps"
R9=$(for d in "$T/sessions"/*-286-dev-"$today"-9-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
v9_date=${v9#*-dev.}; v9_date=${v9_date%.*}; v9_N=${v9##*.}
v9_code=$(( 10#${v9_date:2:6} * 100 + 10#$v9_N ))
v9_digest=$(cut -d' ' -f1 "$T/in9/polyforge-android-$v9-arm64.apk.content-digest")
ok 'android-only v9：android 到 v9 且带 contentDigest，主机/Mac/Linux 留旧版，只上传 android' bash -c '
  android=$1/dl/channels/dev/android/manifest.json
  [[ $(jq -r .payload "$android" | base64 -d | jq -r .version) == "$3" ]] &&
  [[ $(jq -r .payload "$android" | base64 -d | jq -r .contentDigest) == "$9" ]] &&
  [[ $(jq -r .payload "$android" | base64 -d | jq -r .versionName) == "$3" ]] &&
  [[ $(jq -r .payload "$android" | base64 -d | jq -r .versionCode) == "$6" ]] &&
  [[ $(jq -r .payload "$android" | base64 -d | jq -r .file) == "polyforge-android-$3+$6-arm64.apk" ]] &&
  test -f "$1/dl/channels/dev/android/polyforge-android-$3+$6-arm64.apk" &&
  [[ $(cat "$1/latest/dev/android") == "polyforge-android-$3+$6-arm64.apk" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/bundle/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$4" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/mac/manifest.json" | base64 -d | jq -r .version) == "$5" ]] &&
  [[ $(jq -r .payload "$1/dl/channels/dev/linux-client/linux-amd64/manifest.json" | base64 -d | jq -r .version) == "$7" ]] &&
  [[ $(sha256sum "$1/site/install-mac-dev.sh" | cut -d" " -f1) == "$8" ]] &&
  jq -e --arg v "$3" --arg h "$4" --arg m "$5" --arg l "$7" \
    ".live.android == \$v and .live.mac == \$m and .live[\"bundle/linux-amd64\"] == \$h and .live[\"linux-client/linux-amd64\"] == \$l" "$2/channel/plan.json" > /dev/null &&
  jq -e --arg v "$3" \
    "(.pointers | keys | all(startswith(\"dl/channels/dev/android/\") or . == \"dl/channels/dev/index.json\")) and
     (.files | keys | all(startswith(\"dl/channels/dev/android/\")))" "$2/channel/plan.json" > /dev/null &&
  ! grep -q "install-mac-dev.sh" "$2/channel/post-check.txt" &&
  grep -q "/channels/dev/android/" "$2/channel/post-check.txt" &&
  ! grep -Eq "/channels/dev/(bundle|mac|linux-client|windows-client)/" "$2/channel/post-check.txt"' \
  _ "$VMROOT" "$R9" "$v9" "$v4" "$v8" "$v9_code" "$v6" "$install_sha8" "$v9_digest"

v10=0.3.0-dev.$today.10
B=$T/bad-pkg; make_input "$B" "$v10" seed10
apk=polyforge-android-$v10-arm64.apk
sed -i 's/^package=.*/package=dev.polyforge.android/' "$B/$apk"
(cd "$B" && sha256sum "$apk") > "$B/$apk.sha256"
blocked 'dev-publish：APK 包名不是 dev 包 → 拒绝' '包名是 dev\.polyforge\.android' dev_release --from "$B" --apps "$all_apps"
B=$T/bad-vname; make_input "$B" "$v10" seed10
sed -i "s/^version=.*/version=0.3.0-dev.$today.9/" "$B/$apk"
(cd "$B" && sha256sum "$apk") > "$B/$apk.sha256"
blocked 'dev-publish：APK versionName 与发布版本不符 → 拒绝' 'versionName 是 0\.3\.0-dev\..*9，应为' dev_release --from "$B" --apps "$all_apps"
ok '被拒的安卓发布没有改 android 指针（仍是 v9）' bash -c '
  [[ $(jq -r .payload "$1/dl/channels/dev/android/manifest.json" | base64 -d | jq -r .version) == "$2" ]]' _ "$VMROOT" "$v9"
v11=0.3.0-dev.$today.11
B=$T/no-pin; make_input "$B" "$v11" gatefail
blocked 'dev-publish：APK 安全门失败 → 拒绝' '安卓 APK 安全门失败' dev_release --from "$B" --apps "$all_apps"
ok '被拒的 APK 不被存档（无 android.json）' test ! -e "$T/data/artifacts/android/$v11/android.json"
B=$T/reuse-version; make_input "$B" "$v11" seed11
ok '同一版本重建不报存档冲突并发布成功' dev_release --from "$B" --apps "$all_apps"
ok '同版本重试后 android 指针为 v11' test "$(jq -r .payload "$VMROOT/dl/channels/dev/android/manifest.json" | base64 -d | jq -r .version)" = "$v11"

v12=0.3.0-dev.$today.12
make_input "$T/in12" "$v12" seed11; make_aihub "$REPO" "$T/in12" "$v12" ai12
aihub_files=("polyforge-aihub-deploy-$v12.tar.gz" "polyforge-aihub-$v12-arm64.tar.zst" "polyforge-aihub-$v12-amd64.tar.zst" "polyforge-aihub-$v12-arm64.json" "polyforge-aihub-$v12-amd64.json")
aihub_bad() { local n=$1 pat=$2 cmd=$3; B=$T/bad-aihub-$n; cp -a "$T/in12" "$B"; (cd "$B" && eval "$cmd"); blocked "AIHub $n" "$pat" dev_release --from "$B"; }
aihub_bad missing-cd '缺少 .*json\.content-digest' 'rm polyforge-aihub-$v12-arm64.json.content-digest'
aihub_bad format 'content-digest 格式不对' 'printf garbage\n > polyforge-aihub-$v12-arm64.json.content-digest'
aihub_bad stale '侧车过期' 'printf "%064d  polyforge-aihub-deploy-$v12.tar.gz\n" 0 > polyforge-aihub-deploy-$v12.tar.gz.content-digest'
aihub_bad partial '缺少 polyforge-aihub-.*amd64\.tar\.zst' 'rm polyforge-aihub-$v12-amd64.tar.zst'
mkdir -p "$T/aihub-only"; for f in "${aihub_files[@]}"; do cp "$T/in12/$f" "$T/in12/$f.sha256" "$T/in12/$f.content-digest" "$T/aihub-only/"; done
blocked 'dev-publish：不支持只发 AIHub 的 --from 目录（七件仍必需）' '缺少 polyforge-android-.*src\.tar\.gz' dev_release --from "$T/aihub-only"

TAG=$T/tag-repo; mkdir -p "$TAG/tools" "$TAG/packages" "$TAG/deploy" "$TAG/cmd/aihub" "$TAG/apps/site"
cp -a "$KITDIR" "$TAG/tools/release"; cp "$REPO/tools/android-env.sh" "$TAG/tools/"; cp -a "$REPO/.polyforge" "$TAG/"; cp -a "$REPO/packages/contract" "$TAG/packages/"
cp "$REPO/go.mod" "$TAG/"
cp "$REPO/deploy/Dockerfile" "$TAG/deploy/"; cp "$REPO/apps/site/install-mac-dev.sh" "$REPO/apps/site/segfetch.sh" "$TAG/apps/site/"
printf 'package main\nfunc main() {}\n' > "$TAG/cmd/aihub/main.go"; printf 'node_modules\n' > "$TAG/.gitignore"; ln -s "$REPO/node_modules" "$TAG/node_modules"
git -C "$TAG" init -q -b main; git -C "$TAG" config user.email t@t; git -C "$TAG" config user.name t; git -C "$TAG" add -A; git -C "$TAG" commit -q -m tagfixture
run_at() { local d; d=$(for d in "$T/sessions"/*-286-dev-"$today"-"$1"-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1); printf '%s\n' "$d"; }
acd12=$(cut -d' ' -f1 "$T/in12/polyforge-aihub-deploy-$v12.tar.gz.content-digest")
v12_ok() {
  dev_release_in "$TAG" --from "$T/in12" || return 1
  local r a p; r=$(run_at 12); [[ -n $r ]] || return 1
  jq -e --arg v "$v12" "((.pointers // {}) | keys | sort) == [\"dl/channels/dev/aihub/amd64/manifest.json\",\"dl/channels/dev/aihub/arm64/manifest.json\",\"dl/channels/dev/index.json\"] and .live[\"aihub/amd64\"] == \$v and .live[\"aihub/arm64\"] == \$v" "$r/channel/plan.json" > /dev/null || return 1
  for a in arm64 amd64; do
    p=$(python3 -I -c 'import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))["payload"])); print(p["contentDigest"], p["deploy"]["sha256"])' "$VMROOT/dl/channels/dev/aihub/$a/manifest.json") || return 1
    [[ $p == "$acd12 "* ]] || return 1
    grep -q "pointer ok  https://dl.example.test/channels/dev/aihub/$a/manifest.json" "$r/channel/post-check.txt" || return 1
    grep -q "file ok     https://dl.example.test/channels/dev/aihub/$a/polyforge-aihub-$v12-$a.tar.zst" "$r/channel/post-check.txt" || return 1
    grep -q "file ok     https://dl.example.test/channels/dev/aihub/$a/polyforge-aihub-deploy-$v12.tar.gz" "$r/channel/post-check.txt" || return 1
  done
  [[ $(git -C "$TAG" cat-file -t "refs/tags/v$v12") == tag && $(git -C "$TAG" rev-parse "refs/tags/v$v12^{commit}") == $(git -C "$TAG" rev-parse HEAD) ]] &&
  ! git -C "$REPO" rev-parse -q --verify "refs/tags/v$v12" > /dev/null
}
ok 'AIHub 变化（临时仓库）：只发 aihub 两架构，带 contentDigest；信封带 contentDigest；公网后检查覆盖两架构指针与文件哈希；打 annotated tag' v12_ok
ok 'tag 被 released_versions 与 shipped_revs 读到（复用现有记录机制）' bash -c '. "$1"; shipped_revs "$2" "" | grep -qx "v$3" && released_versions "$2" "" | grep -qx "v$3"' _ "$KITDIR/lib/common.sh" "$TAG" "$v12"

v13=0.3.0-dev.$today.13; make_input "$T/in13" "$v13" seed11; make_aihub "$REPO" "$T/in13" "$v13" ai13
rc_is 'AIHub 发布公网后检查失败 → exit 10，回退，不打 tag' 10 dev_release_corrupt "$TAG" --from "$T/in13"
ok '失败的 AIHub 发布不改 aihub 指针，也不创建 tag v13' bash -c '[[ $(jq -r .payload "$1/dl/channels/dev/aihub/arm64/manifest.json" | base64 -d | jq -r .version) == "$2" ]] && ! git -C "$3" rev-parse -q --verify "refs/tags/v$4" > /dev/null' _ "$VMROOT" "$v12" "$TAG" "$v13"
R13F=$(for d in "$T/sessions"/*-286-dev-"$today"-13-*; do grep -q $'^publish-vm\t10\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
retry13() { dev_resume_in "$TAG" "$R13F" --resume publish-vm && [[ $(git -C "$TAG" cat-file -t "refs/tags/v$v13") == tag && $(git -C "$TAG" rev-parse "refs/tags/v$v13^{commit}") == $(git -C "$TAG" rev-parse HEAD) ]]; }
ok 'AIHub 重试：同一运行 --resume publish-vm 成功并打 annotated tag v13' retry13
v14=0.3.0-dev.$today.14; make_input "$T/in14" "$v14" seed11; make_aihub "$REPO" "$T/in14" "$v14" ai14
git -C "$TAG" tag -a -m retry "v$v14" "$(git -C "$TAG" rev-parse HEAD)"
v14_ok() { dev_release_in "$TAG" --from "$T/in14" && [[ $(git -C "$TAG" rev-parse "refs/tags/v$v14^{commit}") == $(git -C "$TAG" rev-parse HEAD) ]]; }
ok 'AIHub 发布：tag 已存在且指向同一提交 → 成功（重试可重入）' v14_ok
v15=0.3.0-dev.$today.15; make_input "$T/in15" "$v15" seed11; make_aihub "$REPO" "$T/in15" "$v15" ai15
old_head=$(git -C "$TAG" rev-parse HEAD); printf 'second\n' > "$TAG/second.txt"; git -C "$TAG" add second.txt; git -C "$TAG" commit -q -m second; git -C "$TAG" tag -a -m wrong "v$v15" "$old_head"
blocked 'AIHub 发布：tag 已存在但指向别的提交 → 拒绝' '标签 .* 已存在并指向' dev_release_in "$TAG" --from "$T/in15"
ok '被拒后 aihub 指针仍是 v14，tag v15 仍指向旧提交' bash -c '[[ $(jq -r .payload "$1/dl/channels/dev/aihub/arm64/manifest.json" | base64 -d | jq -r .version) == "$2" && $(git -C "$3" rev-parse "refs/tags/v$4^{commit}") == "$5" ]]' _ "$VMROOT" "$v14" "$TAG" "$v15" "$old_head"
v16=0.3.0-dev.$today.16; make_input "$T/in16" "$v16" seed16
ok '不含 AIHub 的 dev 发布（临时仓库）：不发 aihub，不打 tag' dev_release_in "$TAG" --from "$T/in16" --apps "$all_apps"
R16=$(run_at 16)
ok '无 AIHub 发布没有 tag v16，plan 不含 aihub 指针' bash -c '! git -C "$1" rev-parse -q --verify "refs/tags/v$3" > /dev/null && ! jq -e ".pointers | keys | any(startswith(\"dl/channels/dev/aihub/\"))" "$2/channel/plan.json" > /dev/null' _ "$TAG" "$R16" "$v16"
v17=0.3.0-dev.$today.17; make_input "$T/in17" "$v17" seed16; make_aihub "$REPO" "$T/in17" "$v17" ai14
blocked 'dev-publish：含 AIHub 时全部系列内容未变 → 拒绝' '内容没有变化' dev_release_in "$TAG" --from "$T/in17"
v18=0.3.0-dev.$today.18; make_input "$T/in18" "$v18" seed18; make_aihub "$REPO" "$T/in18" "$v18" ai14
ok 'AIHub 存在但内容未变：只发有变化系列，跳过 aihub，不打 tag' dev_release_in "$TAG" --from "$T/in18"
R18=$(run_at 18)
ok 'AIHub 未变：plan 不含 aihub 指针，线上 aihub 留 v14，无 tag v18' bash -c '! git -C "$1" rev-parse -q --verify "refs/tags/v$4" > /dev/null && ! jq -e ".pointers | keys | any(startswith(\"dl/channels/dev/aihub/\"))" "$2/channel/plan.json" > /dev/null && [[ $(jq -r .payload "$3/dl/channels/dev/aihub/arm64/manifest.json" | base64 -d | jq -r .version) == "$5" ]]' _ "$TAG" "$R18" "$VMROOT" "$v18" "$v14"

live_is() { local want=$1 s; shift; for s; do [[ $(jq -r .payload "$VMROOT/dl/channels/dev/$s/manifest.json" | base64 -d | jq -r .version) == "$want" ]] || return 1; done; }
v19=0.3.0-dev.$today.19; make_input "$T/in19" "$v19" seed19
install_sha16=$(sha256sum "$VMROOT/site/install-mac-dev.sh" | cut -d' ' -f1)
all_held="mac linux-client windows-client android（要带上就加 --apps $all_apps）"
host_only19() {
  prints "$T/apps.out" native-host "$all_held" --from "$T/in19" --dry-run && prints "$T/apps.out" native-host "$all_held" --from "$T/in19" &&
    live_is "$v19" bundle/linux-amd64 bundle/linux-arm64 bundle/darwin-arm64 && live_is "$v16" mac linux-client/linux-amd64 windows-client/windows-amd64 android &&
    [[ $(sha256sum "$VMROOT/site/install-mac-dev.sh" | cut -d' ' -f1) == "$install_sha16" ]]
}
ok '不写 --apps：只发主机，列出攒着的四个应用' host_only19
v20=0.3.0-dev.$today.20; make_input "$T/in20" "$v20" seed20
mac20() {
  prints "$T/apps.out" 'native-host mac' "linux-client windows-client android（要带上就加 --apps $all_apps）" --from "$T/in20" --apps mac &&
    live_is "$v20" bundle/linux-amd64 mac && live_is "$v16" linux-client/linux-amd64 android && grep -q "$v20" "$VMROOT/site/install-mac-dev.sh"
}
ok '--apps mac：只多发 Mac' mac20
v21=0.3.0-dev.$today.21; make_input "$T/in21" "$v21" seed21
resume21() {
  dev_release --from "$T/in21" --apps mac --until stage && live_is "$v20" mac && dev_release --resume stage > "$T/apps.out" 2>&1 || return 1
  ! grep -q '这次发：\|这次不发：' "$T/apps.out" && live_is "$v21" bundle/linux-amd64 mac && live_is "$v16" linux-client/linux-amd64 android
}
ok '--apps mac 停在 stage，--resume stage 后发的还是 Mac' resume21
v22=0.3.0-dev.$today.22; make_input "$T/in22" "$v22" seed21
before=$(find "$T/sessions" -mindepth 1 -maxdepth 1 | wc -l)
held22='内容没有变化.*有变化、这次不发：linux-client windows-client android（要带上就加 --apps linux-client,windows-client,android）'
blocked '只有应用变了、没点名 → 拒绝并列出' "$held22" dev_release --from "$T/in22"
blocked '只有应用变了、没点名：试发也拒绝并列出' "$held22" dev_release --from "$T/in22" --dry-run
ok '只有应用变了、没点名：不建运行目录' test "$(find "$T/sessions" -mindepth 1 -maxdepth 1 | wc -l)" = "$before"
blocked '--apps：不认识的名字 → 拒绝' '不认识的应用' dev_release --from "$T/in22" --apps mac,ios
blocked '--apps：用空格隔开 → 拒绝' '不认识的应用' dev_release --from "$T/in22" --apps 'mac linux-client'
blocked '--apps：续跑时再写 → 拒绝' '续跑沿用该运行的 --apps' dev_release --resume stage --apps mac
blocked '--apps：别的模式 → 拒绝' '--apps 只用于 dev-publish' bash "$KITDIR/dev-release.sh" client --apps mac

others() {
  (cd "$VMROOT" && find dl latest site -type f ! -path '*/windows-client/*' ! -path dl/channels/dev/index.json -exec sha256sum {} + | sort)
}
windows22() {
  local before
  before=$(others) && prints "$T/apps.out" windows-client "linux-client android（要带上就加 --apps windows-client,linux-client,android）" --from "$T/in22" --apps windows-client &&
    live_is "$v22" windows-client/windows-amd64 && [[ $(cat "$VMROOT/latest/dev/windows-client/windows-amd64") == "Polyforge-$v22-windows-amd64.exe" ]] &&
    diff <(echo "$before") <(others)
}
ok '--apps windows-client：只发 Windows，别的系列的清单、文件和 latest 一个字节不变' windows22

openssl genpkey -algorithm ed25519 -out "$T/test-key.pem" 2> /dev/null
openssl pkey -in "$T/test-key.pem" -pubout -out "$T/test-pub.pem" 2> /dev/null
publish_channel() (
  local ch=$1 key=key pub=pub name=dev f=$T/in12 step
  export VERSION=$2 DIST_CHANNEL=$1 W=$T/ch-$2 L=$T/ch-$2/logs DRY=0 DIST_MAX_DISK_PCT=101 ENVELOPE_MJS=$KITDIR/lib/envelope.mjs
  [[ $ch != test ]] || { key=test-key; pub=test-pub; name="test"; }
  export DIST_KEY=$T/$key.pem DIST_PUBKEY=$T/$pub.pem DIST_KEY_NAME=$name
  mkdir -p "$L" "$W/channel-input" "$W/aihub"
  make_aihub "$REPO" "$W/aihub" "$VERSION" ai12
  if [[ ${3:-aihub} == aihub ]]; then
    # shellcheck source=../../lib/common.sh
    (. "$TAG/tools/release/lib/common.sh"; aihub_items "$W" "$VERSION")
  else
    jq -cn --arg f "$f/Polyforge-$v12-linux-amd64.tar.gz" --arg n "Polyforge-$VERSION-linux-amd64.tar.gz" '{kind: "linux-client", arch: "amd64", file: $f, name: $n, payload: {}}'
  fi | jq -s --arg c "$ch" --arg v "$VERSION" '{channel: $c, version: $v, items: .}' > "$W/channel-input/items.json"
  git -C "$TAG" rev-parse "${4:-HEAD}" > "$W/source-commit.txt"
  for step in stage rehearse publish-vm; do bash "$TAG/tools/release/lib/steps/$step.sh" || return; done
)
channel_tag_is() { publish_channel "$1" "$2" aihub "$3" && [[ $(git -C "$TAG" cat-file -t "refs/tags/v$2") == tag && $(git -C "$TAG" rev-parse "refs/tags/v$2^{commit}") == "$(git -C "$TAG" rev-parse "$3")" ]]; }
channel_no_tag() { publish_channel "$@" && ! git -C "$TAG" rev-parse -q --verify "refs/tags/v$2" > /dev/null; }
ok 'rc 频道发布 AIHub：打 annotated tag，指向冻结的提交' channel_tag_is rc 0.3.0-rc.90 HEAD~1
ok 'release 频道发布 AIHub：打 annotated tag，指向冻结的提交' channel_tag_is release 0.3.0 HEAD~1
ok 'test 频道发布 AIHub：不打 tag' channel_no_tag test 0.3.0-rc.91
ok 'rc 频道发布不含 AIHub：不打 tag' channel_no_tag rc 0.3.0-rc.92 linux-client
git -C "$TAG" tag -a -m wrong v0.3.0-rc.93 HEAD~1
blocked 'rc 频道发布 AIHub：tag 已存在但指向别的提交 → 拒绝' '标签 .* 已存在并指向' publish_channel rc 0.3.0-rc.93
ok '被拒后 rc 频道的 aihub 指针仍是 rc.90' bash -c '[[ $(jq -r .payload "$1/dl/channels/rc/aihub/arm64/manifest.json" | base64 -d | jq -r .version) == 0.3.0-rc.90 ]]' _ "$VMROOT"

printf '\ndev-channel-test：通过 %d 失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
