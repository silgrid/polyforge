#!/usr/bin/env bash
# dev-publish end to end against a fake VM: the five input files and their .sha256 sidecars, the version read from
# them, native-envelope signing (read minClient from the tar), stage.mjs signing the Mac/Linux envelopes,
# install-mac-dev.sh rendering, the full stage -> rehearse -> publish-vm -> prune-vm pipeline on channel dev, and no
# release state.
# Throwaway key, temp config, temp mirror/VM: no network, no real key, no real channel.
# shellcheck disable=SC2016
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
KITDIR=$(cd -- "$HERE/../.." && pwd -P)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { local n=$1; shift; if ( "$@" ) > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$n"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
rc_is() { local n=$1 want=$2; shift 2; ( "$@" ) > "$T/out" 2>&1; local rc=$?
  if [[ $rc == "$want" ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 rc=%s 得 %s\n' "$n" "$want" "$rc"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
blocked() { local n=$1 pattern=$2; shift 2; ( "$@" ) > "$T/out" 2>&1; local rc=$?
  if [[ $rc == 1 ]] && grep -Eq -- "$pattern" "$T/out"; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 rc=1 且匹配 %s（实际 rc=%s）\n' "$n" "$pattern" "$rc"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
repack_file() {   # repack_file DIR VERSION linux|mac ASAR_ENTRY...
  local dir=$1 v=$2 kind=$3 tmp; shift 3; tmp=$(mktemp -d)
  node "$HERE/asar-fixture.mjs" ${TRUNCATE:+--truncate} "$tmp/app.asar" "$@"
  if [[ $kind == linux ]]; then
    mkdir -p "$tmp/vol/0.3.0-dev/resources"; cp "$tmp/app.asar" "$tmp/vol/0.3.0-dev/resources/app.asar"
    tar -czf "$dir/Polyforge-$v-linux-amd64.tar.gz" -C "$tmp/vol" 0.3.0-dev
    (cd "$dir" && sha256sum "Polyforge-$v-linux-amd64.tar.gz") > "$dir/Polyforge-$v-linux-amd64.tar.gz.sha256"
  else
    mkdir -p "$tmp/vol/Polyforge Dev.app/Contents/Resources"
    info_plist > "$tmp/vol/Polyforge Dev.app/Contents/Info.plist"
    cp "$tmp/app.asar" "$tmp/vol/Polyforge Dev.app/Contents/Resources/app.asar"
    tar -cf "$dir/Polyforge-$v-arm64.dmg" -C "$tmp/vol" "Polyforge Dev.app"
    (cd "$dir" && sha256sum "Polyforge-$v-arm64.dmg") > "$dir/Polyforge-$v-arm64.dmg.sha256"
  fi
  rm -rf "$tmp"
}

mkdir -p "$T/bin" "$T/target" "$T/dmgtools" "$T/home"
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
if [[ \$code == 200 && -n \$out && \$out != /dev/null ]]; then cp "\$path" "\$out"; fi
if [[ -n \$fmt ]]; then
  case \$fmt in *redirect_url*) printf '%s %s' "\$code" "\$redirect" ;; *) printf '%s' "\$code" ;; esac
fi
[[ \$code == 200 || \$f == 0 ]] || exit 22
EOF
printf '#!/bin/sh\nfor a; do last=$a; done\necho "-----a--------e------- $last"\n' > "$T/bin/lsattr"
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
export PF_DMG_TOOLS=$T/dmgtools
info_plist() {
  cat <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.polyforge.client.dev</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
</dict></plist>
PLIST
}

make_input() {   # make_input DIR VERSION
  local dir=$1 v=$2 p os arch tmp
  rm -rf "$dir"; mkdir -p "$dir"
  for p in linux-amd64 linux-arm64 darwin-arm64; do
    os=${p%-*}; arch=${p#*-}
    tmp=$(mktemp -d)
    printf '{"version":"%s","platform":"%s/%s","commit":"%s","minClient":"0.3.0-rc.5"}\n' \
      "$v" "$os" "$arch" "$(printf 'a%.0s' {1..40})" > "$tmp/.release.json"
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$tmp" -cf "$dir/polyforge-host-$v-$p.tar" .release.json
    rm -rf "$tmp"
    (cd "$dir" && sha256sum "polyforge-host-$v-$p.tar") > "$dir/polyforge-host-$v-$p.tar.sha256"
  done
  write_client_archives "$dir" "$v"
}
write_client_archives() {   # write_client_archives DIR VERSION [ASAR_ENTRY...]
  local dir=$1 v=$2 tmp
  shift 2
  local entries=("$@"); [[ ${#entries[@]} -gt 0 ]] || entries=(out/main/index.js out/main/ssh-session-test.js)
  node "$HERE/asar-fixture.mjs" "$dir/app.asar" "${entries[@]}"
  tmp=$(mktemp -d); mkdir -p "$tmp/0.3.0-dev/resources"
  cp "$dir/app.asar" "$tmp/0.3.0-dev/resources/app.asar"
  tar -czf "$dir/Polyforge-$v-linux-amd64.tar.gz" -C "$tmp" 0.3.0-dev
  rm -rf "$tmp"
  tmp=$(mktemp -d); mkdir -p "$tmp/Polyforge Dev.app/Contents/Resources"
  info_plist > "$tmp/Polyforge Dev.app/Contents/Info.plist"
  cp "$dir/app.asar" "$tmp/Polyforge Dev.app/Contents/Resources/app.asar"
  tar -cf "$dir/Polyforge-$v-arm64.dmg" -C "$tmp" "Polyforge Dev.app"
  rm -rf "$tmp"
  for f in "Polyforge-$v-arm64.dmg" "Polyforge-$v-linux-amd64.tar.gz"; do
    (cd "$dir" && sha256sum "$f") > "$dir/$f.sha256"
  done
  rm -f "$dir/app.asar"
}
dev_release() {   # dev_release ARGS...
  env HOME="$T/home" RELEASE_SESSIONS="$T/sessions" RELEASE_RAW="$T/raw" RELEASE_RUN_LOCK="$T/run.lock" \
    RELEASE_STATE_DIR="$T/state" RELEASE_HEAVY_LOCK="$T/heavy.lock" DIST_MAX_DISK_PCT=101 RUN_DIR="${RUN_DIR:-}" \
    bash "$KITDIR/dev-release.sh" dev-publish "$@"
}
today=$(date -u +%Y%m%d)
v1=0.3.0-dev.$today.1
v2=0.3.0-dev.$today.2
make_input "$T/in1" "$v1"
make_input "$T/in2" "$v2"

# Input validation and CLI restrictions.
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

ok 'dev-publish dry-run：列出签名/build，不建运行目录' bash -c '
  before=$(find "$2/sessions" -mindepth 1 -maxdepth 1 | wc -l)
  out=$(env HOME="$2/home" RELEASE_SESSIONS="$2/sessions" RELEASE_RAW="$2/raw" RELEASE_RUN_LOCK="$2/run.lock" \
    RELEASE_STATE_DIR="$2/state" DIST_MAX_DISK_PCT=101 bash "$1/dev-release.sh" dev-publish --from "$2/in1" --dry-run 2>&1)
  rc=$?
  [[ $rc == 0 && $out == *"native-envelope.mjs sign"*"--channel dev "*"--min-client 0.3.0-rc.5 "* &&
     $out == *"stage.mjs build"* && $out != *"--site-builder"* && $out == *"$3"* ]] &&
  (( $(find "$2/sessions" -mindepth 1 -maxdepth 1 | wc -l) == before ))' _ "$KITDIR" "$T" "$v1"

ok 'dev-publish v1：stage → rehearse → publish-vm → prune-vm' dev_release --from "$T/in1"
R1=$(for d in "$T/sessions"/*-286-dev-$today-1-*; do grep -q $'^prune-vm\t0\t' "$d/steps.tsv" 2>/dev/null && echo "$d"; done | head -n 1)
ok 'v1：运行目录名、计划四步全 0、无 handoff、无发布状态' bash -c '
  [[ -n $1 && $(awk -F "\t" "!/^#/ { print \$1 }" "$1/steps.tsv" | paste -sd " ") == "stage rehearse publish-vm prune-vm" ]] &&
  [[ $(awk -F "\t" "!/^#/ && \$2 != 0" "$1/steps.tsv" | wc -l) == 0 ]] &&
  [[ ! -e $1/handoff.md && ! -e $2/state/last-release.env && ! -e $2/state/releases.tsv ]] &&
  grep -qx "MODE=dev-publish" "$1/release.env" && grep -qx "VERSION=$3" "$1/release.env"' _ "$R1" "$T" "$v1"
ok 'v1：三个平台的 native-host 信封（channel dev、minClient 来自 tar）与 tar、DMG、Linux tar.gz 上线' bash -c '
  for p in linux-amd64 linux-arm64 darwin-arm64; do
    d=$1/dl/channels/dev/bundle/$p/$3
    test -f "$d/polyforge-host-$3-$p.tar" && test -f "$1/dl/channels/dev/bundle/$p/manifest-$3.json" || exit 1
    python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"channel\"]==\"dev\" and p[\"version\"]==sys.argv[2] and p[\"kind\"]==\"native-host\" and p[\"minClient\"]==\"0.3.0-rc.5\"" "$1/dl/channels/dev/bundle/$p/manifest-$3.json" "$3" || exit 1
  done
  test -f "$1/dl/channels/dev/mac/Polyforge-$3-arm64.dmg" &&
  test -f "$1/dl/channels/dev/linux-client/linux-amd64/Polyforge-$3-linux-amd64.tar.gz"' _ "$VMROOT" "$T" "$v1"
ok 'v1：mac 信封只含 DMG（file=dmg，无 dmg/zip 字段）；Linux 信封 platform linux/amd64；index 是 dev' bash -c '
  python3 -I - "$1" "$2" <<"PY"
import base64, json, sys
root, v = sys.argv[1], sys.argv[2]
def payload(path):
    return json.loads(base64.b64decode(json.load(open(path))["payload"]))
mac = payload(f"{root}/dl/channels/dev/mac/manifest-{v}.json")
assert mac["kind"] == "mac-app" and mac["channel"] == "dev" and mac["version"] == v
assert mac["file"] == f"Polyforge-{v}-arm64.dmg" and "dmg" not in mac and "zip" not in json.dumps(mac)
lin = payload(f"{root}/dl/channels/dev/linux-client/linux-amd64/manifest-{v}.json")
assert lin["kind"] == "linux-client" and lin["platform"] == "linux/amd64" and lin["file"] == f"Polyforge-{v}-linux-amd64.tar.gz"
idx = payload(f"{root}/dl/channels/dev/index.json")
assert idx["channel"] == "dev" and idx["version"] == v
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
     ! -e "$1/latest/dev/mac.dmg" ]]' _ "$VMROOT" "$MIRROR" "$v1" "$MIRROR/root"
ok 'v1：VM 与镜像目录一致，快照存在' bash -c '
  diff <(cd "$1/dl" && find . -type f -exec sha256sum {} + | sort) <(cd "$2/dl" && find . -type f -exec sha256sum {} + | sort) &&
  ls "$3/snapshots/"*.json > /dev/null' _ "$VMROOT" "$MIRROR/root" "$MIRROR"

ok 'dev-publish v2：跑到 publish-vm（版本已进频道）' dev_release --from "$T/in2" --until publish-vm
R2=$(find "$T/sessions" -mindepth 1 -maxdepth 1 -name "*-286-dev-$today-2-*" | sort | tail -n 1)
ok 'v2：publish-vm 后没跑 prune-vm' bash -c '[[ $(awk -F "\t" "!/^#/ { print \$1 }" "$1/steps.tsv" | paste -sd " ") == "stage rehearse publish-vm" ]]' _ "$R2"
ok_resume() { local n=$1; shift; if ( RUN_DIR="$R2" "$@" ) > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$n"; tail -n 12 "$T/out" | sed 's/^/    /'; fi; }
ok_resume 'v2：publish-vm 后版本已在频道里，--resume prune-vm 跳过比频道新的检查' dev_release --resume prune-vm
ok 'v2：运行目录、指针与别名为 v2，v1 文件仍保留，发布状态仍未写' bash -c '
  [[ -n $1 && $(awk -F "\t" "!/^#/ && \$2 != 0" "$1/steps.tsv" | wc -l) == 0 ]] && grep -qx "VERSION=$3" "$1/release.env" &&
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$2/dl/channels/dev/mac/manifest.json" "$3" &&
  [[ $(cat "$2/latest/dev/mac") == "Polyforge-$3-arm64.dmg" ]] &&
  test -f "$2/dl/channels/dev/mac/Polyforge-$4-arm64.dmg" &&
  [[ ! -e $5/state/last-release.env && ! -e $5/state/releases.tsv ]]' _ "$R2" "$VMROOT" "$v2" "$v1" "$T"

# Input versions not newer than the channel, or incomplete, do not publish or change pointers.
rc_is 'dev-publish：v1 不比频道现有的 v2 新 → 失败' 1 dev_release --from "$T/in1"
B=$T/bad-in4; v3=0.3.0-dev.$today.3; make_input "$B" "$v3"; rm "$B/polyforge-host-$v3-darwin-arm64.tar"
rc_is 'dev-publish：输入缺一件 → 失败' 1 dev_release --from "$B"
ok '失败后 VM 的 dev 指针仍是 v2，发布状态仍未写' bash -c '
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$1/dl/channels/dev/mac/manifest.json" "$2" &&
  [[ ! -e $3/state/last-release.env && ! -e $3/state/releases.tsv ]]' _ "$VMROOT" "$v2" "$T"

# Client package checks run before signing: ASAR entries, outer/unpacked entries, and missing/unreadable app.asar.
B=$T/bad-node-mac; make_input "$B" "$v3"; repack_file "$B" "$v3" mac out/main/index.js out/main/chunks/sshcrypto-CA0Cccz8.node
blocked '客户端检查：Mac ASAR 含 .node → 拒绝并指出路径' 'FAIL mac .*app\.asar.*out/main/chunks/sshcrypto-CA0Cccz8\.node' dev_release --from "$B"
B=$T/bad-node-linux; make_input "$B" "$v3"; repack_file "$B" "$v3" linux out/main/index.js out/main/chunks/sshcrypto-CA0Cccz8.node
blocked '客户端检查：Linux ASAR 含 .node → 拒绝并指出路径' 'FAIL linux .*app\.asar.*out/main/chunks/sshcrypto-CA0Cccz8\.node' dev_release --from "$B"
ln -s "$KITDIR" "$T/kit-link"
blocked '客户端检查：经目录软链接调用坏包仍拒绝' 'FAIL linux .*sshcrypto-CA0Cccz8\.node' node "$T/kit-link/lib/client-package-check.mjs" "$B/Polyforge-$v3-linux-amd64.tar.gz"
B=$T/bad-unpacked; make_input "$B" "$v3"; TMPU=$(mktemp -d); tar -xzf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPU"
mkdir -p "$TMPU/0.3.0-dev/resources/app.asar.unpacked"; : > "$TMPU/0.3.0-dev/resources/app.asar.unpacked/optional.node"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPU" 0.3.0-dev; rm -rf "$TMPU"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
blocked '客户端检查：外层 unpacked 含 .node → 拒绝并指出路径' 'FAIL linux .*resources/app\.asar\.unpacked/optional\.node' dev_release --from "$B"
B=$T/bad-asar; make_input "$B" "$v3"; TMPC=$(mktemp -d); mkdir -p "$TMPC/0.3.0-dev/resources"; printf 'not an asar\n' > "$TMPC/0.3.0-dev/resources/app.asar"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPC" 0.3.0-dev; rm -rf "$TMPC"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
blocked '客户端检查：app.asar 不可读 → 拒绝' 'FAIL linux .*unreadable app\.asar' dev_release --from "$B"
B=$T/bad-truncated; make_input "$B" "$v3"; TRUNCATE=1 repack_file "$B" "$v3" linux out/main/index.js out/main/ssh-session-test.js
blocked '客户端检查：app.asar 正文被截断 → 拒绝' 'FAIL linux .*invalid app\.asar file range out/main/index\.js' dev_release --from "$B"
B=$T/bad-missing; make_input "$B" "$v3"; TMPM=$(mktemp -d); mkdir -p "$TMPM/0.3.0-dev/resources"
tar -czf "$B/Polyforge-$v3-linux-amd64.tar.gz" -C "$TMPM" 0.3.0-dev; rm -rf "$TMPM"
(cd "$B" && sha256sum "Polyforge-$v3-linux-amd64.tar.gz") > "$B/Polyforge-$v3-linux-amd64.tar.gz.sha256"
blocked '客户端检查：缺 app.asar → 拒绝' 'FAIL linux .*missing app\.asar' dev_release --from "$B"
ok '被拒的客户端包没有上线（dev 指针仍是 v2）' bash -c '
  python3 -I -c "import base64,json,sys; p=json.loads(base64.b64decode(json.load(open(sys.argv[1]))[\"payload\"])); assert p[\"version\"]==sys.argv[2]" "$1/dl/channels/dev/mac/manifest.json" "$2" &&
  [[ ! -e $3/state/last-release.env && ! -e $3/state/releases.tsv ]]' _ "$VMROOT" "$v2" "$T"

printf '\ndev-channel-test：通过 %d 失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
