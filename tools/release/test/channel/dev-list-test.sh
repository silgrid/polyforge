#!/usr/bin/env bash
# The site's developer list: the VM's forced command vm/files/pf-dev-hashes (a copy whose list lives in a temp
# directory, under dash) and vm/refresh-dev-list.sh against a fake AIHub (fake curl) and a fake VM (fake ssh running
# that copy as sshd would). No VM, no AIHub, no network, no real key. Must run as root (the writer chowns to root).
# Exit 0 = every case passes.
# The bash -c snippets read their own $1.. at run time: single quotes are meant.
# shellcheck disable=SC2016
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
VMK=$HERE/../../vm
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
[[ $(id -u) == 0 ]] || { echo 'dev-list-test 需要 root（写入工具把名单 chown 给 root）'; exit 1; }
SH=$(command -v dash || echo sh)
pass=0 fail=0
check() { local n=$1; shift; if "$@"; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL %s\n' "$n"; fi; }

SITE=$T/etc/site
LIST=$SITE/dev-channel-hashes
mkdir -p "$SITE"
sed -e "s#^LIST=.*#LIST=$LIST#" "$VMK/files/pf-dev-hashes" > "$T/pf-dev-hashes"
h() { printf '%s' "$1" | sha256sum | cut -d ' ' -f1; }   # h TEXT: a valid line
A=$(h a) B=$(h b) C=$(h c)
write() { SSH_ORIGINAL_COMMAND=${CMD-write} "$SH" "$T/pf-dev-hashes"; }   # write < LIST

# --------------------------------------------------------------- the writer
printf '%s\n%s\n' "$A" "$B" > "$T/in"
out=$(write < "$T/in")
check '合法名单：写入，答 ok 行数 sha256' test "$out" = "ok 2 $(sha256sum < "$T/in" | cut -d ' ' -f1)"
check '合法名单：内容逐字节相同' cmp -s "$T/in" "$LIST"
check '合法名单：root:root 0644' test "$(stat -c '%u:%g %a' "$LIST")" = '0:0 644'
check '合法名单：目录里没有临时文件' test "$(find "$SITE" -mindepth 1 | wc -l)" = 1
cp "$LIST" "$T/before"
refused() {   # refused NAME: the last write exited 2, the list is the one before, no temp file is left
  local n=$1 rc=$2
  check "$n：exit 2" test "$rc" = 2
  check "$n：原名单不动" cmp -s "$T/before" "$LIST"
  check "$n：不留临时文件" test "$(find "$SITE" -mindepth 1 | wc -l)" = 1
}
bad() {   # bad NAME: stdin is refused (no pipe into it: the counters live in this shell)
  write > /dev/null 2>&1
  refused "$1" $?
}
printf '%s\n' "${A^^}" > "$T/x"; bad '大写十六进制' < "$T/x"
printf '%s\n' "${A:1}" > "$T/x"; bad '63 位' < "$T/x"
printf '%s0\n' "$A" > "$T/x"; bad '65 位' < "$T/x"
printf '%s \n' "$A" > "$T/x"; bad '行尾空格' < "$T/x"
printf '%s\r\n' "$A" > "$T/x"; bad 'CRLF' < "$T/x"
printf '%s\n\n' "$A" > "$T/x"; bad '空行' < "$T/x"
printf '%s' "$A" > "$T/x"; bad '最后一行没有换行' < "$T/x"
printf '%s\n%s\0\n' "$A" "${B:1}" > "$T/x"; bad 'NUL 字节' < "$T/x"
printf 'g%s\n' "${A:1}" > "$T/x"; bad '非十六进制字符' < "$T/x"
yes "$A" | head -n 4033 > "$T/x"; bad '超过 262144 字节（4033 行）' < "$T/x"
CMD='' bad '没有命令' < "$T/in"
CMD='write x' bad '多余参数' < "$T/in"
CMD='id' bad '别的命令' < "$T/in"
CMD='write; id' bad '命令里带 shell 语法' < "$T/in"
yes "$A" | head -n 4032 > "$T/max"
check '262144 字节以内（4032 行）：接受' bash -c '[[ $(SSH_ORIGINAL_COMMAND=write "$1" "$2" < "$3") == "ok 4032 "* ]]' _ "$SH" "$T/pf-dev-hashes" "$T/max"
out=$(write < /dev/null)
check '空输入：名单清空（没有开发者）' test "$out" = "ok 0 $(sha256sum < /dev/null | cut -d ' ' -f1)" -a ! -s "$LIST"
chmod 0600 "$LIST"
write < "$T/in" > /dev/null
check '替换后又是 0644' test "$(stat -c '%a' "$LIST")" = 644
mv "$SITE" "$T/site-away"
write < "$T/in" > /dev/null 2>&1
check '目录不在：exit 2，不建目录' test $? = 2 -a ! -e "$SITE"
mv "$T/site-away" "$SITE"

# --------------------------------------------------------------- remote-provision.sh: root's authorized_keys
# The block that installs the key line, cut from remote-provision.sh and run against a temp directory for root's .ssh.
RS=$T/root-ssh
sed -n '/^devlist_cmd=/,/^mv -f "\$ak_tmp"/p' "$VMK/files/remote-provision.sh" |
  sed "s#^root_ssh=.*#root_ssh=$RS#; s#install -d -m 0700 -o root -g root#install -d -m 0700#" > "$T/authorize.sh"
authorize() { SSH_ALLOW_FROM=198.51.100.7 DEVLIST_KEY="ssh-ed25519 $1" bash -eu "$T/authorize.sh"; }
check 'remote-provision：截出的 authorized_keys 块非空' grep -q 'grep -vF' "$T/authorize.sh"
authorize AAAAnew1 && cp "$RS/authorized_keys" "$T/ak-first"
check '没有 authorized_keys：建出只有这一行，0600' bash -c '
  [[ $(cat "$1/authorized_keys") == "from=\"198.51.100.7\",restrict,command=\"/usr/local/bin/pf-dev-hashes\" ssh-ed25519 AAAAnew1" && $(stat -c %a "$1/authorized_keys") == 600 ]]' _ "$RS"
printf 'ssh-ed25519 AAAAprovision root-key\nfrom="x",restrict,command="/usr/local/bin/pf-dev-hashes" ssh-ed25519 AAAAold\nssh-rsa AAAAother owner\n' > "$RS/authorized_keys"
authorize AAAAnew2
check '已有的别的 key 逐字节保留、顺序不变；旧的名单 key 行换成新的' bash -c '
  [[ $(cat "$1/authorized_keys") == "ssh-ed25519 AAAAprovision root-key
ssh-rsa AAAAother owner
from=\"198.51.100.7\",restrict,command=\"/usr/local/bin/pf-dev-hashes\" ssh-ed25519 AAAAnew2" ]]' _ "$RS"
cp "$RS/authorized_keys" "$T/ak-once"
authorize AAAAnew2
check '重跑：字节不变（幂等）' cmp -s "$T/ak-once" "$RS/authorized_keys"
check '不留临时文件' test "$(find "$RS" -mindepth 1 | wc -l)" = 1

# --------------------------------------------------------------- refresh-dev-list.sh
mkdir -p "$T/bin" "$T/cfg"
printf 'admin-secret-token\n' > "$T/cfg/admin-key"
chmod 600 "$T/cfg/admin-key"
: > "$T/cfg/devlist"
cat > "$T/cfg/release.env" <<CFG
PF_RELEASE_SIGNING_KEY=$T/cfg/no
PF_RELEASE_PUBLIC_KEY=$T/cfg/no
PF_RELEASE_DATA_DIR=$T/cfg/no
PF_RELEASE_MIRROR=$T/cfg/no
PF_RELEASE_STATE_DIR=$T/cfg/no
PF_RELEASE_SCRATCH=$T/cfg/no
PF_RELEASE_DL_ORIGIN=https://dl.invalid
PF_RELEASE_SITE_ORIGIN=https://site.invalid
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=devlisttest
PF_RELEASE_VM_PUB_KEY=$T/cfg/no
PF_RELEASE_VM_DEVLIST_KEY=$T/cfg/devlist
PF_RELEASE_AIHUB_ORIGIN=https://hub.invalid
PF_RELEASE_AIHUB_ADMIN_KEY=$T/cfg/admin-key
CFG
chmod 600 "$T/cfg/release.env"
export PF_RELEASE_CONFIG=$T/cfg/release.env
# fake curl: records its argv and the headers it read from stdin (-H @-); answers FAKE_HUB_CODE with FAKE_HUB_BODY's
# file for exactly the polyforge project's export URL, 404 otherwise.
cat > "$T/bin/curl" <<EOF
#!/bin/bash
printf '%s\n' "\$*" >> "$T/curl-argv"
out= url= hdr=
while (( \$# )); do case \$1 in -o) out=\$2; shift 2 ;; -w|--max-time) shift 2 ;; -H) hdr=\$2; shift 2 ;; -*) shift ;; *) url=\$1; shift ;; esac; done
[[ \$hdr == @- ]] && cat > "$T/curl-stdin"
code=\${FAKE_HUB_CODE:-200}
[[ \$url == https://hub.invalid/api/v1/projects/polyforge/key-hashes ]] || code=404
[[ \$code == 200 ]] && cp "\$FAKE_HUB_BODY" "\$out" || printf '{"code":"X"}' > "\$out"
printf '%s' "\$code"
EOF
# fake ssh: records its argv; the last argument is the remote command, run through the forced command as sshd would
cat > "$T/bin/ssh" <<EOF
#!/bin/bash
printf '%s\n' "\$*" >> "$T/ssh-argv"
for a; do last=\$a; done
SSH_ORIGINAL_COMMAND=\$last exec $SH $T/pf-dev-hashes
EOF
chmod +x "$T/bin/"*
export PATH=$T/bin:$PATH
refresh() { bash "$VMK/refresh-dev-list.sh" "$@"; }

printf '%s\n%s\n%s\n' "$A" "$B" "$C" > "$T/hub-body"
out=$(FAKE_HUB_BODY=$T/hub-body refresh 2>&1)
check "刷新：成功（$out）" test $? = 0
check '刷新：VM 名单 = AIHub 导出' cmp -s "$T/hub-body" "$LIST"
check '刷新：admin key 只经 curl 的 stdin（Authorization 头）' test "$(cat "$T/curl-stdin")" = 'Authorization: Bearer admin-secret-token'
check '刷新：admin key 不在 curl 与 ssh 的参数里、不在输出里' bash -c '! grep -q admin-secret-token "$1/curl-argv" "$1/ssh-argv" && [[ $2 != *admin-secret-token* ]]' _ "$T" "$out"
check '刷新：ssh 用开发者名单私钥登 root，命令 write' bash -c 'grep -qx -- ".*-i $1/cfg/devlist root@192.0.2.10 write" "$1/ssh-argv"' _ "$T"
cp "$LIST" "$T/before"
: > "$T/ssh-argv"
FAKE_HUB_BODY=$T/hub-body FAKE_HUB_CODE=403 refresh > /dev/null 2>&1
check 'AIHub 答 403：失败' test $? = 1
check 'AIHub 答 403：没连 VM，名单不动' bash -c '[[ ! -s $1/ssh-argv ]] && cmp -s "$1/before" "$2"' _ "$T" "$LIST"
printf '%s\n' "${A^^}" > "$T/bad-body"
FAKE_HUB_BODY=$T/bad-body refresh > /dev/null 2>&1
check '导出格式不对：失败（VM 的写入工具拒绝）' test $? = 1
check '导出格式不对：名单不动' cmp -s "$T/before" "$LIST"
DEVLIST_PROJECT=other FAKE_HUB_BODY=$T/hub-body refresh > /dev/null 2>&1
check 'DEVLIST_PROJECT 换项目：请求那个项目的导出（这里 404 → 失败）' test $? = 1
chmod 644 "$T/cfg/admin-key"
FAKE_HUB_BODY=$T/hub-body refresh > /dev/null 2>&1
check 'admin key 文件其他人可读：拒绝' test $? = 1
chmod 600 "$T/cfg/admin-key"
grep -v '^PF_RELEASE_VM_DEVLIST_KEY=' "$T/cfg/release.env" > "$T/cfg/no-devlist.env"
chmod 600 "$T/cfg/no-devlist.env"
out=$(PF_RELEASE_CONFIG=$T/cfg/no-devlist.env FAKE_HUB_BODY=$T/hub-body refresh 2>&1)
check '缺 PF_RELEASE_VM_DEVLIST_KEY：失败并点名' bash -c '[[ $1 == *PF_RELEASE_VM_DEVLIST_KEY* ]]' _ "$out"
: > "$T/curl-argv"
out=$(refresh --dry-run 2>&1)
check 'dry-run：只打印，不连 AIHub 和 VM' bash -c '[[ ! -s $1/curl-argv && $2 == *key-hashes* && $2 != *admin-secret-token* ]]' _ "$T" "$out"

printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
