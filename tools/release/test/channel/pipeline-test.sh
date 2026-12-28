#!/usr/bin/env bash
# The channel steps (stage, rehearse, publish-vm, prune-vm) end to end against a fake VM: a temp pf-channel root reached only through a
# copy of vm/files/pf-channel-ssh, with fake ssh (sets SSH_ORIGINAL_COMMAND as sshd does; FAKE_SSH_DROP=<verb> loses that command, FAKE_STATUS=<jq filter> edits the status answers), rsync, curl and lsattr. Throwaway key and
# mirror: no VM, no network. The bash -c snippets read their own $1.. at run time: single quotes are meant.
# shellcheck disable=SC2016
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
KITDIR=$(cd -- "$HERE/../.." && pwd -P)
T=$(mktemp -d)
trap '[[ -n ${KEEP_T:-} ]] || rm -rf "$T"' EXIT
# A config of its own: run by itself, the test never reads the operator's.
printf 'PF_RELEASE_%s\n' DL_ORIGIN=https://dl.example.test SITE_ORIGIN=https://site.example.test VM_HOST=192.0.2.10 VM_PUB_USER=nobody \
  "PUBLIC_KEY=$KITDIR/../gate/release-public.pem" {SIGNING_KEY,DATA_DIR,MIRROR,STATE_DIR,SCRATCH,VM_PUB_KEY}="$T/none" > "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env
# shellcheck source=../../lib/common.sh
. "$KITDIR/lib/common.sh"
pass=0 fail=0
ok() { local n=$1; shift; if ( "$@" ) > "$T/out" 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL（应成功）%s\n' "$n"; tail -n 8 "$T/out" | sed 's/^/    /'; fi; }
rc_is() { local n=$1 want=$2; shift 2; ( "$@" ) > "$T/out" 2>&1; local rc=$?
  if [[ $rc == "$want" ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s：要 rc=%s 得 %s\n' "$n" "$want" "$rc"; tail -n 8 "$T/out" | sed 's/^/    /'; fi; }

VMROOT=$T/vm
mkdir -p "$VMROOT/incoming" "$T/bin" "$T/target"
printf '#!/bin/sh\nPF_CHANNEL_ROOT=%s exec python3 -I %s "$@"\n' "$VMROOT" "$PF_CHANNEL" > "$T/target/pf-channel"
sed -e "s#^PF_CHANNEL=.*#PF_CHANNEL=$T/target/pf-channel#" -e 's#^RRSYNC=.*#RRSYNC=/bin/false#' \
  "$VM_KIT/files/pf-channel-ssh" > "$T/target/pf-channel-ssh"
chmod +x "$T/target/pf-channel" "$T/target/pf-channel-ssh"
cat > "$T/bin/ssh" <<EOF
#!/bin/bash
# fake ssh: the last argument is the remote command; run it through the forced command as sshd would
for a; do last=\$a; done
[[ -z \${FAKE_SSH_DROP:-} || \$last != "\$FAKE_SSH_DROP"* ]] || { echo 'fake ssh: connection lost' >&2; exit 255; }
export SSH_ORIGINAL_COMMAND=\$last
[[ \$last != status* ]] || { set -o pipefail; sh $T/target/pf-channel-ssh | jq "\${FAKE_STATUS:-.}"; exit; }
exec sh $T/target/pf-channel-ssh
EOF
cat > "$T/bin/rsync" <<EOF
#!/bin/bash
# fake rsync: SRC/ <user>@host:RUN/ → the fake VM's incoming/RUN/
src= dst=
while (( \$# )); do case \$1 in -e) shift 2 ;; -*) shift ;; *) if [[ -z \$src ]]; then src=\$1; else dst=\$1; fi; shift ;; esac; done
run=\${dst#*:}; run=\${run%/}
[[ \$run =~ ^[0-9]{8}T[0-9]{6}Z-[a-z0-9-]+\$ ]] || { echo "fake rsync: bad destination \$dst" >&2; exit 12; }
mkdir -p "$VMROOT/incoming/\$run" && cp -a "\$src." "$VMROOT/incoming/\$run/"
EOF
cat > "$T/bin/curl" <<EOF
#!/bin/bash
# fake curl: $DL_ORIGIN/<path> → the fake VM's dl/<path>, $SITE_ORIGIN/<path> → its site/<path>;
# FAKE_CURL_CORRUPT=1 serves one wrong byte, FAKE_CURL_CORRUPT_SITE=1 only for $SITE_ORIGIN,
# FAKE_CURL_GONE=<code> is the answer for a file that is not there
out= fmt= url= f=0
while (( \$# )); do case \$1 in -o) out=\$2; shift 2 ;; -w) fmt=\$2; shift 2 ;; --max-time) shift 2 ;; -f*|-*f*) f=1; shift ;; -*) shift ;; *) url=\$1; shift ;; esac; done
corrupt=\${FAKE_CURL_CORRUPT:-0}
case \$url in
  $DL_ORIGIN/*) path=$VMROOT/dl/\${url#$DL_ORIGIN/} ;;
  $SITE_ORIGIN/*) path=$VMROOT/site/\${url#$SITE_ORIGIN/}; [[ \${FAKE_CURL_CORRUPT_SITE:-0} == 1 ]] && corrupt=1 ;;
  *) path=/nonexistent ;;
esac
if [[ -f \$path ]]; then code=200; else code=\${FAKE_CURL_GONE:-404}; fi
if [[ \$code == 200 && -n \$out ]]; then
  if [[ \$corrupt == 1 && \$out != /dev/null ]]; then { cat "\$path"; printf x; } > "\$out"; else cat "\$path" > "\$out"; fi
fi
[[ -n \$fmt ]] && printf '%s' "\$code"
[[ \$code == 200 || \$f == 0 ]] || exit 22
EOF
printf '#!/bin/sh\nfor a; do last=$a; done\necho "-----a--------e------- $last"\n' > "$T/bin/lsattr"
chmod +x "$T/bin/"*
export PATH=$T/bin:$PATH

openssl genpkey -algorithm ed25519 -out "$T/test-private.pem" 2> /dev/null
openssl pkey -in "$T/test-private.pem" -pubout -out "$T/test-public.pem" 2> /dev/null
export MIRROR=$T/mirror DIST_CHANNEL=test DIST_KEY_NAME=test DIST_KEY=$T/test-private.pem DIST_PUBKEY=$T/test-public.pem
export ENVELOPE_MJS=$LIB/envelope.mjs DRY=0 DIST_MAX_DISK_PCT=101
MIRROR_ROOT=$MIRROR/root   # as common.sh derives it (the steps this test starts derive their own from MIRROR)
seed=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
base=0.0.$(date +%s)

release() {   # release N [STEP...]: run the steps for version base-dev.N in W=$T/wN
  local n=$1 step
  shift
  export VERSION=$base-dev.$n W=$T/w$n L=$T/w$n/logs
  mkdir -p "$L"
  if [[ ! -f $W/channel-input/items.json ]]; then
    bash "$VM_KIT/lib/dummy-items.sh" "$W/channel-input" test "$VERSION" "$seed" || return 1
    mkdir -p "$W/site/verify"
    printf 'echo %s\n' "$VERSION" > "$W/site/install-mac.sh"
    printf '<p>%s</p>\n' "$VERSION" > "$W/site/verify/index.html"
    jq --arg s "$W/site" '.items += [
      {kind: "site", file: "\($s)/install-mac.sh", path: "install-mac.sh"},
      {kind: "site", file: "\($s)/verify/index.html", path: "verify/index.html"}]' \
      "$W/channel-input/items.json" > "$W/items.json" && mv "$W/items.json" "$W/channel-input/items.json"
  fi
  for step in "$@"; do bash "$LIB/steps/$step.sh" || return $?; done
}
in_w() {   # in_w N CMD...: CMD with the context of version base-dev.N
  local n=$1
  shift
  VERSION=$base-dev.$n W=$T/w$n L=$T/w$n/logs "$@"
}
alias_is() { [[ $(cat "$VMROOT/latest/test/$1" 2> /dev/null) == "$2" && $(cat "$MIRROR_ROOT/latest/test/$1" 2> /dev/null) == "$2" ]] ||
  { echo "alias $1: VM '$(cat "$VMROOT/latest/test/$1" 2> /dev/null)' mirror '$(cat "$MIRROR_ROOT/latest/test/$1" 2> /dev/null)' want '$2'"; return 1; }; }
vm_tree() { (cd "$VMROOT" && find dl site -type f -exec sha256sum {} + | sort); }
mirror_tree() { (cd "$MIRROR_ROOT" && find dl site -type f -exec sha256sum {} + | sort); }
vm_pointer_version() { python3 -I -c 'import base64,json,sys; print(json.loads(base64.b64decode(json.load(open(sys.argv[1]))["payload"]))["version"])' "$VMROOT/dl/channels/test/$1/manifest.json"; }

ok 'v1：stage → rehearse → publish-vm' release 1 stage rehearse publish-vm
ok 'v1：mac 指针在 fake VM 上是 v1' test "$(vm_pointer_version mac)" = "$base-dev.1"
# Compact JSON (JSON.stringify): install-mac.sh and every other envelope reader parse exactly these bytes.
ok 'v1：每个签名 payload 是紧凑 JSON' bash -c 'for f in "$1"/payloads/*; do
  node -e "const b=require(\"fs\").readFileSync(process.argv[1],\"utf8\"); process.exit(b===JSON.stringify(JSON.parse(b))?0:1)" "$f" || { echo "不紧凑：$f"; exit 1; }; done; ls "$1"/payloads/* > /dev/null' _ "$T/w1/channel"
ok 'v1：主页文件已上线（fake VM）' bash -c 'grep -qx "echo $2" "$1/site/install-mac.sh"' _ "$VMROOT" "$base-dev.1"
ok 'v1：latest 别名指向 v1 的 zip（VM 与镜像目录）' alias_is mac "Polyforge-$base-dev.1-arm64.zip"
ok 'v1：Linux 客户端的 latest 别名指向 v1 的 tar.gz' alias_is linux-client/linux-amd64 "Polyforge-$base-dev.1-linux-amd64.tar.gz"
status_alias() { pub_ssh status --json | jq -r '.aliases["latest/test/mac"]'; }
ok 'v1：VM 的 status --json 报告别名' test "$(status_alias)" = "Polyforge-$base-dev.1-arm64.zip"
ok 'v1：上线文件 0444' bash -c '[[ $(stat -c %a "$1"/dl/channels/test/mac/Polyforge-'"$base"'-dev.1-arm64.zip) == 444 ]]' _ "$VMROOT"
ok 'v1：镜像目录与 VM 一致，快照已存' bash -c 'diff <(cd "$1/dl" && find . -type f | sort) <(cd "$3/dl" && find . -type f | sort) && ls "$2"/snapshots/*.json' _ "$VMROOT" "$MIRROR" "$MIRROR_ROOT"
ok 'v1：incoming 已清空（VM 与镜像目录）' bash -c '[[ -z $(ls "$1/incoming") && -z $(ls "$2/incoming") ]]' _ "$VMROOT" "$MIRROR_ROOT"
rc_is 'stage 拒绝真私钥对应的公钥' 1 env DIST_PUBKEY="$PUBKEY" bash -c 'export VERSION='"$base"'-dev.99 W='"$T"'/wx L='"$T"'/wx; mkdir -p $L; bash "$1"' _ "$LIB/steps/stage.sh"
rc_is 'stage：私钥与给定公钥不配对时拒绝' 1 env DIST_KEY="$T/other.pem" bash -c 'openssl genpkey -algorithm ed25519 -out "$1" 2>/dev/null; export VERSION='"$base"'-dev.98 W='"$T"'/wy L='"$T"'/wy; mkdir -p $L/channel-input; bash "$2" "$L/channel-input" test $VERSION s; mv $L/channel-input $W/; bash "$3"' _ "$T/other.pem" "$VM_KIT/lib/dummy-items.sh" "$LIB/steps/stage.sh"
rc_is 'stage：同号重发被拒（v1 已上线）' 1 bash -c 'export VERSION='"$base"'-dev.1 W='"$T"'/w1b L='"$T"'/w1b/logs; mkdir -p $L; cp -a '"$T"'/w1/channel-input $W/; bash "$1"' _ "$LIB/steps/stage.sh"

for n in 2 3 4 5 6; do ok "v$n：stage → rehearse → publish-vm" release "$n" stage rehearse publish-vm; done
ok 'v6 上线' test "$(vm_pointer_version linux-client/linux-amd64)" = "$base-dev.6"
ok 'prune-vm（6 版保留 5）' release 6 prune-vm
ok 'v1 的清单、zip、tar.gz 已删；v2 仍在；每个系列留 5 版' bash -c '
  d=$1/dl/channels/test; [[ ! -e $d/mac/manifest-$2-dev.1.json && ! -e $d/mac/Polyforge-$2-dev.1-arm64.zip &&
  ! -e $d/linux-client/linux-amd64/manifest-$2-dev.1.json && ! -e $d/linux-client/linux-amd64/Polyforge-$2-dev.1-linux-amd64.tar.gz &&
  -e $d/mac/manifest-$2-dev.2.json ]] &&
  [[ $(ls $d/mac/manifest-*.json | wc -l) == 5 && $(ls $d/linux-client/linux-amd64/*.tar.gz | wc -l) == 5 ]]' _ "$VMROOT" "$base"
ok 'prune-vm 再跑：没有要删的' release 6 prune-vm

# Straight to the VM, bypassing stage.
evil=20261202T000000Z-test-evil
mkdir -p "$VMROOT/incoming/$evil/files/dl/channels/test/mac"
printf 'other bytes' > "$VMROOT/incoming/$evil/files/dl/channels/test/mac/Polyforge-$base-dev.6-arm64.zip"
jq -n --arg r "$evil" --arg v "$base-dev.7" --arg p "dl/channels/test/mac/Polyforge-$base-dev.6-arm64.zip" \
  --arg s "$(printf 'other bytes' | sha256sum | cut -d ' ' -f1)" '{schema:1, run:$r, channel:"test", version:$v, items:[{path:$p, sha256:$s, size:11}]}' \
  > "$VMROOT/incoming/$evil/PROMOTE.json"
before=$(cd "$VMROOT" && find dl -type f -exec sha256sum {} + | sort; cat ledger.tsv)
cp "$VMROOT/ledger.tsv" "$T/ledger-before.tsv"
rc_is '覆盖已上线文件：VM 拒绝（exit 1）' 1 pub_ssh promote "$evil" --confirm "$base-dev.7"
ok '被拒后 VM 一字未改' test "$before" = "$(cd "$VMROOT" && find dl -type f -exec sha256sum {} + | sort; cat ledger.tsv)"
ok 'drop-incoming 清掉恶意上传' pub_ssh drop-incoming "$evil"

# v7's rehearse has the run directory on its own mount of the mirror's filesystem (one st_dev, two mounts, like a container's home and
# its workspace): link() across mounts is EXDEV, so rehearse must copy the mirror. The case first proves that setup.
ok 'v7：stage' release 7 stage
ok 'v7：rehearse 跨挂载点（同 st_dev、硬链接被拒）→ 完整复制镜像目录，通过' in_w 7 unshare -m bash -c '
  mount --bind "$1" "$1" || exit 1
  [[ $(stat -c %d "$1") == "$(stat -c %d "$2")" ]] || { echo "setup: not one st_dev"; exit 1; }
  ! ln "$(find "$2" -type f -print -quit)" "$1/link-probe" 2> /dev/null || { echo "setup: link() works, not cross-mount"; exit 1; }
  out=$(bash "$3" 2>&1); rc=$?; printf "%s\n" "$out"
  [[ $rc == 0 && $out == *"完整复制"* ]]' _ "$T/w7" "$MIRROR_ROOT" "$LIB/steps/rehearse.sh"
vm_before=$(cd "$VMROOT" && find . -type f | sort)
rc_is 'v7：VM 上的 pf-channel 不是 kit 的 → 停' 1 in_w 7 env FAKE_STATUS='.helpers["pf-channel"] = "0"' bash "$LIB/steps/publish-vm.sh"
rc_is 'v7：VM 剩余空间不够 → 停' 1 in_w 7 env FAKE_STATUS='.disk_free_bytes = 1' bash "$LIB/steps/publish-vm.sh"
ok 'v7：两次都停在上传之前，VM 上什么都没多' test "$vm_before" = "$(cd "$VMROOT" && find . -type f | sort)"
rc_is 'v7：公网后检查失败 → 回退，exit 10' 10 in_w 7 env FAKE_CURL_CORRUPT=1 bash "$LIB/steps/publish-vm.sh"
ok 'v7 回退后 VM 指针仍是 v6' test "$(vm_pointer_version mac)" = "$base-dev.6"
ok 'v7 回退后镜像目录与 VM 相同' bash -c 'diff <(cd "$1/dl" && find . -type f -exec sha256sum {} + | sort) <(cd "$2/dl" && find . -type f -exec sha256sum {} + | sort)' _ "$VMROOT" "$MIRROR_ROOT"
ok 'v7 回退后 latest 别名仍是 v6（VM 与镜像目录）' alias_is mac "Polyforge-$base-dev.6-arm64.zip"
ok 'v7 回退后主页文件仍是 v6' grep -qx "echo $base-dev.6" "$VMROOT/site/install-mac.sh"
rc_is 'v7：主页文件公网字节不符 → 回退，exit 10' 10 in_w 7 env FAKE_CURL_CORRUPT_SITE=1 bash "$LIB/steps/publish-vm.sh"
ok 'v7（主页回退）后 mac 指针仍是 v6' test "$(vm_pointer_version mac)" = "$base-dev.6"
ok 'v7（主页回退）后主页文件仍是 v6' grep -qx "echo $base-dev.6" "$VMROOT/site/install-mac.sh"
ok 'v7：续跑 publish-vm 成功' in_w 7 bash "$LIB/steps/publish-vm.sh"
ok 'v7：主页文件是 v7' grep -qx "echo $base-dev.7" "$VMROOT/site/install-mac.sh"
ok 'v7 上线' test "$(vm_pointer_version mac)" = "$base-dev.7"
ok 'v7：latest 别名是 v7（VM 与镜像目录）' alias_is mac "Polyforge-$base-dev.7-arm64.zip"

snap=$MIRROR/snapshots/$(cat "$T/w7/channel/run").json
revert_to() { pub_ssh revert test --snapshot - --confirm "$(sha256sum < "$1" | cut -d ' ' -f1)" < "$1"; }
ok 'revert --snapshot 回到 v6（mac、bundle、index）' revert_to "$snap"
ok 'revert 后 mac 指针是 v6' test "$(vm_pointer_version mac)" = "$base-dev.6"
ok 'revert 后 VM 的 latest 别名是 v6' test "$(cat "$VMROOT/latest/test/mac")" = "Polyforge-$base-dev.6-arm64.zip"
rm "$VMROOT/latest/test/mac"
refresh_changed() { pub_ssh refresh-aliases | jq -r '.changed | length'; }
ok 'refresh-aliases（经强制命令）从上线指针重建 1 个别名' test "$(refresh_changed)" = 1
ok 'refresh-aliases 后 VM 的 latest 别名是 v6' test "$(cat "$VMROOT/latest/test/mac")" = "Polyforge-$base-dev.6-arm64.zip"
ok 'ledger 只追加：早先的内容是现在的前缀，且更长' bash -c 'head -c "$(wc -c < "$2")" "$1/ledger.tsv" | cmp - "$2" && (( $(wc -c < "$1/ledger.tsv") > $(wc -c < "$2") ))' _ "$VMROOT" "$T/ledger-before.tsv"
ok '镜像目录同样 revert（与 VM 一致）' bash -c 'PF_CHANNEL_ROOT=$1/root python3 -I "$2" revert test --snapshot - --confirm "$(sha256sum < "$3" | cut -d " " -f1)" < "$3"' _ "$MIRROR" "$PF_CHANNEL" "$snap"

# Resuming a step that stopped between the VM and the mirror.
snap_version() { jq -r '.channels.test.pointers["dl/channels/test/mac/manifest.json"].version' "$MIRROR/snapshots/$(cat "$T/w$1/channel/run").json"; }
mirror_revert_to() { pfc_at "$MIRROR_ROOT" revert test --snapshot - --confirm "$(sha256sum < "$1" | cut -d ' ' -f1)" < "$1"; }
both_revert_to() { revert_to "$1" && mirror_revert_to "$1"; }
same_trees() { diff <(vm_tree) <(mirror_tree); }
ok 'v8：stage → rehearse' release 8 stage rehearse
rc_is '收尾断线续跑：两边都换成 v8 后 drop-incoming 断线，publish-vm 停下' 255 in_w 8 env FAKE_SSH_DROP=drop-incoming bash "$LIB/steps/publish-vm.sh"
ok '收尾断线续跑：断线时 VM 已是 v8' test "$(vm_pointer_version mac)" = "$base-dev.8"
ok '收尾断线续跑：续跑完成' in_w 8 bash "$LIB/steps/publish-vm.sh"
ok '收尾断线续跑：快照仍是发布前的 v6' test "$(snap_version 8)" = "$base-dev.6"
ok '收尾断线续跑：按快照回退' both_revert_to "$MIRROR/snapshots/$(cat "$T/w8/channel/run").json"
ok '收尾断线续跑：回退后 VM 是 v6' test "$(vm_pointer_version mac)" = "$base-dev.6"

ok 'v9：stage → rehearse' release 9 stage rehearse
mirror_full() {   # until rm "$T/bin/cp": nothing can be copied into the mirror's incoming/
  printf '#!/bin/sh\nfor a; do last=$a; done\ncase $last in %s/incoming/*) echo "fake cp: No space left on device" >&2; exit 1 ;; esac\nexec /bin/cp "$@"\n' "$MIRROR_ROOT" > "$T/bin/cp"
  chmod +x "$T/bin/cp"
}
mirror_full
rc_is '镜像目录换版失败续跑：VM 换成 v9 后镜像目录写不进去，publish-vm 停下' 1 in_w 9 bash "$LIB/steps/publish-vm.sh"
rm "$T/bin/cp"
mirror_at_v6() { [[ $(vm_pointer_version mac) == "$base-dev.9" && $(cat "$MIRROR_ROOT/latest/test/mac") == "Polyforge-$base-dev.6-arm64.zip" ]]; }
ok '镜像目录换版失败续跑：VM 是 v9，镜像目录还是 v6' mirror_at_v6
stray=dl/channels/test/mac/Polyforge-$base-dev.6-arm64.zip
mv "$MIRROR_ROOT/$stray" "$T/stray"
rc_is '镜像目录换版失败续跑：镜像目录又少了一个旧文件（带外改动），照旧停下' 1 in_w 9 bash "$LIB/steps/publish-vm.sh"
ok '镜像目录换版失败续跑：停下时镜像目录还是 v6' mirror_at_v6
mv "$T/stray" "$MIRROR_ROOT/$stray"
mv "$VMROOT/$stray" "$T/stray"
rc_is '镜像目录换版失败续跑：VM 少了一个旧文件（带外改动），照旧停下' 1 in_w 9 bash "$LIB/steps/publish-vm.sh"
ok '镜像目录换版失败续跑：VM 少了旧文件时，镜像目录也还是 v6' mirror_at_v6
mv "$T/stray" "$VMROOT/$stray"
ok '镜像目录换版失败续跑：续跑完成' in_w 9 bash "$LIB/steps/publish-vm.sh"
ok '镜像目录换版失败续跑：两边都是 v9' alias_is mac "Polyforge-$base-dev.9-arm64.zip"
ok '镜像目录换版失败续跑：两边文件相同' same_trees
ok '镜像目录换版失败续跑：快照仍是发布前的 v6' test "$(snap_version 9)" = "$base-dev.6"

vm_prune() { pub_ssh prune test --confirm "$(pub_ssh prune test --dry-run | jq -r .sha256)"; }
old=dl/channels/test/mac/manifest-$base-dev.2.json
cp -a "$VMROOT" "$T/vm-kept"
ok '只有 VM 退回最旧的 v2' pub_ssh revert test mac --to-version "$base-dev.2" --confirm "$base-dev.2"
both_before=$(vm_tree; mirror_tree)
rc_is 'prune-vm：VM 正在用镜像目录要删的版本 → 停下' 1 in_w 9 bash "$LIB/steps/prune-vm.sh"
ok 'prune-vm：停下时两边都没删' test "$both_before" = "$(vm_tree; mirror_tree)"
rm -rf "$VMROOT" && mv "$T/vm-kept" "$VMROOT"
ok '服务器先清完续跑：VM 修剪了，镜像目录还没有' vm_prune
ok '服务器先清完续跑：v2 只在镜像目录里' bash -c '[[ ! -e $1/$3 && -e $2/$3 ]]' _ "$VMROOT" "$MIRROR_ROOT" "$old"
extra=dl/channels/test/mac/Polyforge-$base-dev.1-arm64.zip
printf 'extra' > "$VMROOT/$extra"
rc_is '服务器先清完续跑：VM 要删镜像目录没有的文件 → 照旧停下' 1 in_w 9 bash "$LIB/steps/prune-vm.sh"
ok '服务器先清完续跑：停下时两边都没删' bash -c '[[ -e $1/$3 && -e $2/$4 ]]' _ "$VMROOT" "$MIRROR_ROOT" "$extra" "$old"
rm "$VMROOT/$extra"
ok '服务器先清完续跑：续跑完成' in_w 9 bash "$LIB/steps/prune-vm.sh"
ok '服务器先清完续跑：镜像目录里的 v2 没了' test ! -e "$MIRROR_ROOT/$old"
ok '服务器先清完续跑：两边文件相同' same_trees
ok '两边回到 v6' both_revert_to "$MIRROR/snapshots/$(cat "$T/w9/channel/run").json"

# dev-release.sh site: the page is rebuilt by a copy of the checkout's apps/site and signer (SV, which the cases edit; SITE_V names its
# root). DIST_KEY names a file that does not exist: a site run that tried to read the private key would fail.
SV=$T/sv/apps
mkdir -p "$SV" "$T/sv/tools/release/lib" "$T/sv/packages/contract"
cp -a "$APPS/site" "$SV/site"
cp "$LIB/envelope.mjs" "$T/sv/tools/release/lib/"
cp -a "$REPO/packages/contract/src" "$T/sv/packages/contract/"
cp "$REPO/packages/contract/package.json" "$T/sv/packages/contract/"
mkdir -p "$T/sessions" "$T/raw"
site_rel() {   # site_rel ARGS...: dev-release.sh site --channel test ARGS with the test's sessions, lock, sources, no key
  env -u ENVELOPE_MJS -u W -u L -u VERSION RELEASE_SESSIONS="$T/sessions" RELEASE_RAW="$T/raw" RELEASE_RUN_LOCK="$T/run.lock" \
    SITE_V="$T/sv" DIST_KEY="$T/no-such-private-key.pem" bash "$KITDIR/dev-release.sh" site --channel test "$@"
}
site_rel_in() { local d=$1; shift; RUN_DIR=$d site_rel "$@"; }   # site_rel_in RUN_DIR ARGS...: resume that run
site_rel_to() { local o=$1; shift; site_rel "$@" > "$o" 2>&1; }  # site_rel_to OUT ARGS...: output kept in OUT
touch "$T/seen-runs"
newest_run() {   # the one run directory created since the last call (names can share a second: no sort by name)
  local d
  d=$(find "$T/sessions" -mindepth 1 -maxdepth 1 -name '*-286-site-*' | sort | comm -13 "$T/seen-runs" -)
  find "$T/sessions" -mindepth 1 -maxdepth 1 -name '*-286-site-*' | sort > "$T/seen-runs"
  [[ $(wc -l <<< "$d") == 1 ]] && printf '%s\n' "$d"
}
dl_before=$(cd "$VMROOT" && find dl -type f -exec sha256sum {} + | sort)
tree_before=$(vm_tree)
mirror_before=$(mirror_tree)
snaps_before=$(find "$MIRROR/snapshots" -type f | wc -l)

ok 'site --dry-run：exit 0' site_rel_to "$T/site-dry.out" --dry-run
ok 'site --dry-run：打印 diff（主页从 dummy 变成 build.mjs 的页面）与后续步骤的命令' bash -c '
  grep -q "^--- live site/install-mac.sh" "$1" && grep -q "^+++ new  site/index.html" "$1" && grep -q "^-echo " "$1" &&
  grep -q "pub_ssh promote" "$1" && grep -q "不签名、不读私钥" "$1"' _ "$T/site-dry.out"
ok 'site --dry-run：什么都没写（无运行目录，VM 与镜像目录不变）' bash -c '
  [[ -z $(find "$1/sessions" "$1/raw" -mindepth 1) && $2 == "$3" && $4 == "$5" ]]' _ "$T" "$tree_before" "$(vm_tree)" "$mirror_before" "$(mirror_tree)"

cp "$VMROOT/ledger.tsv" "$T/ledger-site-0.tsv"
ok 'site：第一次只发主页（stage → rehearse → publish-vm）' site_rel
S1=$(newest_run)
ok 'site：VM 的主页是 build.mjs 从线上 mac 信封 build 的（install-mac.sh 钉住 v6 的 zip）' bash -c '
  for f in index.html 404.html style.css copy.js favicon.svg install-mac.sh verify/index.html; do cmp "$1/site/$f" "$2/channel/upload/files/site/$f" || exit 1; done
  grep -q "$(sha256sum < "$1/dl/channels/test/mac/Polyforge-$3-dev.6-arm64.zip" | cut -c1-64)" "$1/site/install-mac.sh"' _ "$VMROOT" "$S1" "$base"
ok 'site：dl/（信封、index、文件）一字未动' test "$dl_before" = "$(cd "$VMROOT" && find dl -type f -exec sha256sum {} + | sort)"
ok 'site：ledger 新增的都是 site/ 行' bash -c '
  added=$(tail -n +"$(( $(wc -l < "$2") + 1 ))" "$1/ledger.tsv"); [[ -n $added ]] && ! grep -v "^site/" <<< "$added"' _ "$VMROOT" "$T/ledger-site-0.tsv"
ok 'site：运行目录（release.env、steps.tsv 三步 0、handoff 含回退命令）与快照' bash -c '
  [[ -f $1/release.env && $(awk -F "\t" "\$2 == 0" "$1/steps.tsv" | wc -l) == 3 ]] && grep -q "MODE=site" "$1/release.env" &&
  grep -q "已发布" "$1/handoff.md" && grep -q "pub_ssh revert test --snapshot" "$1/handoff.md" &&
  test -f "$2/snapshots/$(cat "$1/channel/run").json" && [[ $(cat "$1/channel/run") == *-test-site-* ]]' _ "$S1" "$MIRROR"
ok 'site：发布后 VM 与镜像目录的 dl/ 与 site/ 相同' test "$(vm_tree)" = "$(mirror_tree)"

tree_before=$(vm_tree)
snaps_before=$(find "$MIRROR/snapshots" -type f | wc -l)
ok 'site：没有改动再跑 → exit 0' site_rel
S2=$(newest_run)
ok 'site：无变化时只有 stage，不上传、不 promote、不存快照' bash -c '
  [[ $1 != "$2" && -f $1/channel/noop && ! -e $1/channel/upload && ! -e $1/channel/run ]] &&
  [[ $(cut -f1 "$1/steps.tsv" | grep -v "^#") == stage ]] && grep -q "主页无变化" "$1/handoff.md" &&
  [[ $3 == "$4" && $(find "$5/snapshots" -type f | wc -l) == "$6" ]]' _ "$S2" "$S1" "$tree_before" "$(vm_tree)" "$MIRROR" "$snaps_before"

printf '\n/* SITEONLY change */\n' >> "$SV/site/src/style.css"
old_css=$(sha256sum < "$VMROOT/site/style.css" | cut -c1-64)
ok 'site：只改 style.css → 发布' site_rel
S3=$(newest_run)
ok 'site：只上传并替换了 site/style.css' bash -c '
  [[ $(jq -c "[.items[].path]" "$1/channel/upload/PROMOTE.json") == "[\"site/style.css\"]" ]] &&
  [[ $(jq -r ".actions[] | \"\(.action) \(.path)\"" "$1/channel/vm-promote.json") == "replace site/style.css" ]] &&
  grep -q "SITEONLY change" "$2/site/style.css" && grep -q "^+/\* SITEONLY change \*/" "$1/channel/site.diff"' _ "$S3" "$VMROOT"

snap3=$MIRROR/snapshots/$(cat "$S3/channel/run").json
ok 'site：revert --snapshot（VM）' revert_to "$snap3"
ok 'site：revert --snapshot（镜像目录）' bash -c 'PF_CHANNEL_ROOT=$1/root python3 -I "$2" revert test --snapshot - --confirm "$(sha256sum < "$3" | cut -d " " -f1)" < "$3"' _ "$MIRROR" "$PF_CHANNEL" "$snap3"
ok 'site：回退后 style.css 回到发布前，其余主页文件与 dl/ 不变，VM = 镜像目录' bash -c '
  [[ $(sha256sum < "$1/site/style.css" | cut -c1-64) == "$2" && $3 == "$4" && $5 == "$6" ]]' _ "$VMROOT" "$old_css" "$tree_before" "$(vm_tree)" "$(vm_tree)" "$(mirror_tree)"

ok 'site：--until stage（style.css 又与线上不同）' site_rel --until stage
S4=$(newest_run)
evil_rel=dl/channels/test/mac/Polyforge-evil-arm64.zip
mkdir -p "$S4/channel/upload/files/dl/channels/test/mac"
printf 'evil' > "$S4/channel/upload/files/$evil_rel"
jq --arg p "$evil_rel" --arg s "$(printf evil | sha256sum | cut -c1-64)" '.items += [{path: $p, sha256: $s, size: 4}]' \
  "$S4/channel/upload/PROMOTE.json" > "$T/promote.json" && mv "$T/promote.json" "$S4/channel/upload/PROMOTE.json"
tree_before=$(vm_tree)
rc_is 'site：upload 里混进 dl/ 文件 → rehearse 前拒绝（rc 1）' 1 site_rel_in "$S4" --resume rehearse
ok 'site：拒绝原因写进日志，steps.tsv 记 rehearse rc 1，VM 未动' bash -c '
  grep -q "非主页条目" "$1"/*/steps/*-rehearse.log && [[ $(tail -n 1 "$2/steps.tsv" | cut -f1,2) == $'"'"'rehearse\t1'"'"' ]] && [[ $3 == "$4" ]]' _ "$T/raw" "$S4" "$tree_before" "$(vm_tree)"
rm -rf "$S4/channel/upload/files/dl"
jq '.items |= map(select(.path | startswith("site/")))' "$S4/channel/upload/PROMOTE.json" > "$T/promote.json" && mv "$T/promote.json" "$S4/channel/upload/PROMOTE.json"
jq --arg p "$evil_rel" '.files[$p] = {sha256: ("0" * 64), size: 4}' "$S4/channel/plan.json" > "$T/plan.json" && mv "$T/plan.json" "$S4/channel/plan.json"
rc_is 'site：plan.json 的 files 不空 → 拒绝（rc 1）' 1 site_rel_in "$S4" --resume rehearse
jq --arg p "$evil_rel" 'del(.files[$p]) | .pointers["dl/channels/test/index.json"] = ("0" * 64)' "$S4/channel/plan.json" > "$T/plan.json" && mv "$T/plan.json" "$S4/channel/plan.json"
rc_is 'site：plan.json 有非 site/ 指针 → 拒绝（rc 1）' 1 site_rel_in "$S4" --resume rehearse
ok 'site：三次拒绝后 VM 仍未动' test "$tree_before" = "$(vm_tree)"

# The page stops writing favicon.svg, which the first site run published.
sed -i "/'favicon.svg': src('favicon.svg'),/d" "$SV/site/build.mjs"
fav=$(sha256sum < "$VMROOT/site/favicon.svg" | cut -c1-64)
site_rel_kept() { FAKE_CURL_GONE=200 site_rel; }
rc_is 'site：删掉的 favicon.svg 公网仍答 200 → 回退，exit 10' 10 site_rel_kept
newest_run > /dev/null
ok 'site：回退后 VM = 镜像目录，favicon.svg 还在' bash -c '[[ $1 == "$2" && -e $3/site/favicon.svg ]]' _ "$(vm_tree)" "$(mirror_tree)" "$VMROOT"
ok 'site：主页不再生成 favicon.svg → 发布' site_rel
S5=$(newest_run)
ok 'site：PROMOTE.json 的 remove、plan 的 site.remove、VM promote 的最后一步都是 favicon.svg；diff 列出「删除」' bash -c '
  [[ $(jq -c .remove "$1/channel/upload/PROMOTE.json") == "[\"site/favicon.svg\"]" && $(jq -c .site.remove "$1/channel/plan.json") == "[\"favicon.svg\"]" ]] &&
  [[ $(jq -r ".actions[-1] | \"\(.action) \(.path) \(.sha256)\"" "$1/channel/vm-promote.json") == "remove site/favicon.svg $2" ]] &&
  grep -q "^删除（发布过、这次不再生成）：site/favicon.svg" "$1/channel/site.diff"' _ "$S5" "$fav"
ok 'site：VM 与镜像目录都没有 favicon.svg 了，公网后检查见 404，handoff 写了删除，VM = 镜像目录' bash -c '
  test ! -e "$1/site/favicon.svg" -a ! -e "$2/site/favicon.svg" && grep -q "^site gone .*/favicon.svg" "$3/channel/post-check.txt" &&
  grep -q "删除（发布过、这次不再生成）\`site/favicon.svg\`" "$3/handoff.md" && [[ $4 == "$5" ]]' _ "$VMROOT" "$MIRROR_ROOT" "$S5" "$(vm_tree)" "$(mirror_tree)"
snap5=$MIRROR/snapshots/$(cat "$S5/channel/run").json
ok 'site：revert --snapshot（VM）把删掉的 favicon.svg 还原' revert_to "$snap5"
ok 'site：revert --snapshot（镜像目录）同样还原，VM = 镜像目录' bash -c '
  PF_CHANNEL_ROOT=$1 python3 -I "$2" revert test --snapshot - --confirm "$(sha256sum < "$3" | cut -d " " -f1)" < "$3" > /dev/null &&
  [[ $(sha256sum < "$4/site/favicon.svg" | cut -c1-64) == "$5" && $(sha256sum < "$1/site/favicon.svg" | cut -c1-64) == "$5" ]]' \
  _ "$MIRROR_ROOT" "$PF_CHANNEL" "$snap5" "$VMROOT" "$fav"
ok 'site：回退后 VM = 镜像目录' test "$(vm_tree)" = "$(mirror_tree)"

# The same removal, stopped twice: before the mirror's turn, then at the end.
mirror_full
rc_is '删主页文件的断线续跑：VM 删了 favicon.svg，镜像目录写不进去，停下' 1 site_rel
rm "$T/bin/cp"
S6=$(newest_run)
ok '删主页文件的断线续跑：favicon.svg 只在镜像目录里' test ! -e "$VMROOT/site/favicon.svg" -a -e "$MIRROR_ROOT/site/favicon.svg"
site_rel_drop() { FAKE_SSH_DROP=drop-incoming site_rel_in "$@"; }
rc_is '删主页文件的断线续跑：续跑换好镜像目录，收尾又断线' 255 site_rel_drop "$S6" --resume publish-vm
ok '删主页文件的断线续跑：再续跑完成' site_rel_in "$S6" --resume publish-vm
ok '删主页文件的断线续跑：两边都没有 favicon.svg 了，其余相同' bash -c 'test ! -e "$1/site/favicon.svg" && [[ $2 == "$3" ]]' _ "$VMROOT" "$(vm_tree)" "$(mirror_tree)"
ok '删主页文件的断线续跑：快照里还有 favicon.svg' jq -e '.site["site/favicon.svg"]' "$MIRROR/snapshots/$(cat "$S6/channel/run").json"
printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
