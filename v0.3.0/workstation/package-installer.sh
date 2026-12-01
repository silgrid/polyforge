#!/usr/bin/env bash
# Package the Linux host installer: OUTPUT_DIR/polyforge-host-installer-VERSION.tar.gz
# with one top directory polyforge-host-installer/ (install-workstation.sh,
# compose.linux.yaml, Caddyfile.linux, README.md) and its .sha256 next to it.
# The bytes depend only on the inputs: sorted entries, fixed owner, modes and
# mtime (SOURCE_DATE_EPOCH, default 0), gzip without name or time. The client
# (shared/workstation-install.ts INSTALLER_DIR) expects the directory name.
set -euo pipefail
umask 022
export LC_ALL=C
die() { printf 'package-installer: %s\n' "$1" >&2; exit 1; }
[[ $# == 2 ]] || { printf 'Usage: %s vX.Y.Z[-dev.N] OUTPUT_DIR\n' "$0" >&2; exit 1; }
version=$1 out=$2
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(dev|gmi)\.[0-9]+)?$ ]] || die 'VERSION must look like the installer --version (vX.Y.Z[-dev.N])'
epoch=${SOURCE_DATE_EPOCH:-0}
[[ $epoch =~ ^[0-9]+$ ]] || die 'SOURCE_DATE_EPOCH must be a number of seconds'
tar --version 2>/dev/null | grep -q 'GNU tar' || die 'GNU tar is required'
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
name=polyforge-host-installer
archive=$name-$version.tar.gz
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd -P)
[[ ! -e $out/$archive && ! -e $out/$archive.sha256 ]] || die "$out/$archive already exists"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/$name"
for file in install-workstation.sh compose.linux.yaml Caddyfile.linux; do
  [[ -f $here/$file && ! -L $here/$file ]] || die "$file must be a regular file next to this script"
  cp -- "$here/$file" "$stage/$name/$file"
done
cat > "$stage/$name/README.md" <<README
# Polyforge 主机安装包 $version

在 Linux amd64 机器上，于本目录运行。需要 Bash、GNU Coreutils、\`flock\`、能访问本机 \`/var/run/docker.sock\` 的 Docker CLI 和 Docker Compose v2。

\`\`\`bash
read -rsp '主机密钥: ' key; printf '\\n' >&2
printf '%s\\n' "\$key" | ./install-workstation.sh \\
  --scheme https --host office.example.com --port 8443 \\
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace \\
  --version $version --key-stdin
\`\`\`

- \`--data-dir\`：数据目录，放主机的全部数据（会话、登录、AIHub 配置）和安装配置。重装或升级时沿用同一个目录。
- \`--workspace-dir\`：工作空间目录，挂到主机的 \`/workspace\`，每个一级子目录是一个工作空间。
- 两个目录由安装器交给 UID 1000（容器用户 \`node\`），不需要 sudo。
- HTTP 明文传输密钥和登录 Cookie，只适合内网或 VPN；其他情况用 HTTPS。
- 完整说明（HTTPS 证书、外层代理、从旧版本迁移）见仓库 \`v0.3.0/workstation/README.md\`。
README
chmod 0755 "$stage/$name" "$stage/$name/install-workstation.sh"
chmod 0644 "$stage/$name/compose.linux.yaml" "$stage/$name/Caddyfile.linux" "$stage/$name/README.md"
tar --sort=name --format=ustar --mtime="@$epoch" --owner=0 --group=0 --numeric-owner \
  -C "$stage" -cf - "$name" | gzip -n -9 > "$stage/$archive"
(cd -- "$stage" && sha256sum -- "$archive") > "$stage/$archive.sha256"
mv -- "$stage/$archive" "$stage/$archive.sha256" "$out/"
cat -- "$out/$archive.sha256"
