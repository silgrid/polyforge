// The shell scripts 数据迁移 runs on the source machine (lanes/D29/MIGX-DESIGN/design.md §2, §4.2), POSIX sh for GNU and
// BSD. They live inside this module rather than beside it: a Bundle's station carries the service's .ts modules only
// (bundle/package.mjs). install-key and remove-key are lanes/D29/MIGX-DESIGN/exp/'s, as the Mac app's copy is
// (client src/main/migration.ts): a change to one changes both.

/**
 * Installs the job's public key on the source (`PUB='…' sh -s` with this on stdin): restrict, a 24 h expiry-time computed
 * on the source (GNU or BSD date). B runs it after the one-time password login; the Mac app runs its copy over its own channel.
 */
export const installKeyScript = `# 装公钥（在源机器上以登录用户执行；由 Mac 客户端 ssh2 / B 的一次性密码登录 / 用户手动执行）。
# 输入：环境变量 PUB = "ssh-ed25519 AAAA… pf-migx:<job>:<host>"。过期时间在源机器本地算（兼容 OpenSSH 7.7+ 的本地时区格式）。
umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || exit 10
exp=$(date -d '+24 hours' +%Y%m%d%H%M 2>/dev/null || date -v+24H +%Y%m%d%H%M) || exit 11
printf 'restrict,expiry-time="%s" %s\\n' "$exp" "$PUB" >> "$HOME/.ssh/authorized_keys" || exit 12
chmod 600 "$HOME/.ssh/authorized_keys"
`;

/** Removes the job's key line (`TAG='pf-migx:<id>:' sh -s` with this on stdin), keeping the file's inode, owner and mode. */
export const removeKeyScript = `# 删公钥：按注释标记删掉本任务那一行；cat > 原文件保留 inode、属主与权限。输入：环境变量 TAG = "pf-migx:<job>:"
f="$HOME/.ssh/authorized_keys"; [ -f "$f" ] || exit 0
t="$f.pf-migx.$$"
grep -vF " $TAG" "$f" > "$t"; rc=$?
[ $rc -le 1 ] || { rm -f "$t"; exit 20; }
cat "$t" > "$f"; rm -f "$t"
`;

/** SSH_ASKPASS for the one-time password login: written to the job's directory (0700) for that one ssh, then removed. */
export const askpassScript = `#!/bin/sh
# SSH_ASKPASS for the one-time password login (migration-ssh.ts): the password is only in this process's environment.
printf '%s\\n' "$PF_MIGX_PASSWORD"
`;

/** The same-machine direct write, run as root on the machine through `setsid -w sh -c <this> pf-migx run|stop …`. */
export const samehostScript = `# Same-machine direct write (migration-samehost.ts; lanes/D29/MIGX-DESIGN/design.md §4.2), as root on the machine.
#   run  <id> <W> <container> <package path> <pkg8> <name> <uid:gid>: copies the package into W/.part-<id>
#        (\`docker cp\`, or \`cp\` when the container is empty: the machine's own file), moves it to W/<pkg8>/package/<name>,
#        checks its sha256 against the package's .sha256 and hands it to <uid:gid>. Started by \`setsid -w\`, so its
#        pidfile names the whole process group. Exit 7: the sha256 differs (the copy is removed); 8: no .sha256.
#   stop <id> <W> <pkg8> <name> <uid:gid>: kills an earlier run's process group and removes what it left: the
#        half-written .part, a copy not yet handed to <uid:gid>, the package directories if they stayed empty.
# W is the machine's path of the target workspace's v02-import directory.
mode=$1 id=$2 W=$3
pid=/tmp/pf-migx-$id.pid
if [ "$mode" = stop ]; then
  p8=$4 name=$5 owner=$6
  p=$(cat "$pid" 2>/dev/null) || p=
  if [ -n "$p" ]; then
    env kill -s TERM -- "-$p" 2>/dev/null
    i=0
    while env kill -s 0 -- "-$p" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    env kill -s KILL -- "-$p" 2>/dev/null
  fi
  rm -f "$pid" "$W/.part-$id"
  F="$W/$p8/package/$name"
  if [ -e "$F" ] && [ "$(stat -c '%u:%g' "$F")" != "$owner" ]; then rm -f "$F"; fi
  rmdir "$W/$p8/package" "$W/$p8" 2>/dev/null
  exit 0
fi
set -e
c=$4 src=$5 p8=$6 name=$7 owner=$8
echo $$ > "$pid"
if [ -n "$c" ]; then docker cp "$c:$src" "$W/.part-$id"; else cp -- "$src" "$W/.part-$id"; fi
mkdir -p "$W/$p8/package"
mv "$W/.part-$id" "$W/$p8/package/$name"
if [ -n "$c" ]; then want=$(docker cp "$c:$src.sha256" - | tar -xOf - | cut -d' ' -f1); else want=$(cut -d' ' -f1 < "$src.sha256"); fi
[ -n "$want" ] || { rm -f "$W/$p8/package/$name" "$pid"; exit 8; }
got=$(sha256sum "$W/$p8/package/$name" | cut -d' ' -f1)
[ "$got" = "$want" ] || { rm -f "$W/$p8/package/$name" "$pid"; exit 7; }
chown "$owner" "$W/$p8" "$W/$p8/package" "$W/$p8/package/$name"
rm -f "$pid"
echo "ok $got"
`;

/**
 * 「把导出工具装进这个容器」 (数据迁移 ③): run in the old container as its default user (`docker exec -i <c> sh -c <this>`)
 * with the export kit as a plain tar on stdin. Byte for byte the Mac app's INSTALL_KIT_SCRIPT (client
 * src/main/migration.ts; a parity test pins the two) until the shared package (SHARED) lands and they become one.
 */
export const installKitScript = `# Installs the export kit (a plain tar on stdin: export-v02/SKILL.md, export-v02/export-v02.mjs) into Pi's and
# Claude Code's skills directories as export-v02. Each copy is unpacked into a temporary directory beside its
# target, checked, then renamed over the old export-v02; a failure puts back what was there and leaves no
# temporary directory. Prints each installed directory. Exits 31 (the tar), 32 (a file missing), 33 (a directory
# not writable), 34 (a rename).
umask 022
p="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills"
c="$HOME/.claude/skills"
n=".export-v02.new.$$"
trap 'rm -rf "$p/$n" "$c/$n"' EXIT
mkdir -p "$p" "$c" || exit 33
set -- "$p"
[ "$(cd "$p" && pwd -P)" = "$(cd "$c" && pwd -P)" ] || set -- "$p" "$c"
for d; do mkdir "$d/$n" || exit 33; done
tar -xf - -C "$p/$n" || { echo '导出工具解不开（容器里要有 tar）' >&2; exit 31; }
whole() { [ -s "$1/$n/export-v02/SKILL.md" ] && [ -s "$1/$n/export-v02/export-v02.mjs" ]; }
whole "$p" || { echo '导出工具不完整' >&2; exit 32; }
if [ $# -gt 1 ]; then cp -R "$p/$n/export-v02" "$c/$n/" && whole "$c" || exit 33; fi
had() { [ -e "$1" ] || [ -L "$1" ]; }
swap() {
  if had "$1/export-v02"; then mv "$1/export-v02" "$1/$n/old" || return 1; fi
  mv "$1/$n/export-v02" "$1/export-v02" && return 0
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
  return 1
}
undo() {
  mv "$1/export-v02" "$1/$n/export-v02" || return 1
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
}
swap "$p" || exit 34
if [ $# -gt 1 ]; then swap "$c" || { undo "$p"; exit 34; }; fi
for d; do printf '%s\\n' "$d/export-v02"; done
`;
