#!/usr/bin/env bash
# Package the Linux host installer (plan-distribution v2 §3.1, §4.2):
#   OUTPUT_DIR/polyforge-host-installer-VERSION.tar.gz   one top directory polyforge-host-installer/ with
#       install-workstation.sh, compose.linux.yaml, Caddyfile.linux, segfetch.sh, image.json, channel.json, README.md
#   OUTPUT_DIR/polyforge-host-installer-VERSION.tar.gz.sha256
#   OUTPUT_DIR/polyforge-host-installer-VERSION.manifest.json   the installer manifest payload without `channel`
#       and `published` (R's stage adds them and signs the envelope): schema, kind, version, file, size, sha256, and
#       the base and caddy objects of image.json
# image.json pins the host image and the Caddy image the installer downloads from the channel (base/amd64/ and
# deps/amd64/): file, size, sha256, rawSize (the tar's bytes), imageId (config digest: the ID in Docker's classic
# image store), manifestDigest (the ID in the containerd image store), the host image's version (from its file
# name polyforge-base-VERSION-amd64.tar.zst) and base level (its label ai.silgrid.polyforge.base.level), the Caddy
# image's source reference. Both come from the zstd-compressed image archives themselves, each with the index.json
# this needs: the host image's written by BuildKit while the release builds it (tools/release images step), the Caddy
# image's a `docker save` of Docker 25 or later; the host image must be linux/amd64 with the entrypoint
# /opt/polyforge/bootstrap/enter-station.sh. channel.json is the host image's channel.json (boot/CONTRACT.md I6.2,
# https origins only: segfetch.sh speaks https), written again as one canonical line.
# The bytes depend only on the inputs: sorted entries, fixed owner, modes and mtime (SOURCE_DATE_EPOCH, default 0),
# gzip without name or time. The client (shared/workstation-install.ts INSTALLER_DIR) expects the directory name.
# Needs GNU tar, zstd and Node 24 (from apps/).
set -euo pipefail
umask 022
export LC_ALL=C
die() { printf 'package-installer: %s\n' "$1" >&2; exit 1; }
usage() {
  printf 'Usage: %s vX.Y.Z[-dev.N|-rc.N] OUTPUT_DIR --base polyforge-base-VERSION-amd64.tar.zst --caddy CADDY.tar.zst\n' "$0" >&2
  printf '         --caddy-source docker.io/library/caddy:TAG@sha256:DIGEST --channel channel.json\n' >&2
  exit 1
}
(($# >= 2)) || usage
version=$1 out=$2
shift 2
base='' caddy='' caddy_source='' channel=''
while (($#)); do
  (($# >= 2)) || usage
  case $1 in
    --base) base=$2 ;;
    --caddy) caddy=$2 ;;
    --caddy-source) caddy_source=$2 ;;
    --channel) channel=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ -n $base && -n $caddy && -n $caddy_source && -n $channel ]] || usage
# The release order's spellings (packages/shared/src/release-order.mjs): a bridge rc.N.M and a development build .dev.M.
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+((-(dev|gmi)\.[0-9]+)|(-rc\.[0-9]+(\.[0-9]+)?)?(\.dev\.[0-9]+)?)$ ]] ||
  die 'VERSION must look like vX.Y.Z[-rc.N[.M]][.dev.M] or vX.Y.Z-dev.N'
epoch=${SOURCE_DATE_EPOCH:-0}
[[ $epoch =~ ^[0-9]+$ ]] || die 'SOURCE_DATE_EPOCH must be a number of seconds'
tar --version 2>/dev/null | grep -q 'GNU tar' || die 'GNU tar is required'
command -v zstd >/dev/null || die 'zstd is required'
command -v node >/dev/null || die 'Node is required'
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
name=polyforge-host-installer
archive=$name-$version.tar.gz
manifest=$name-$version.manifest.json
for file in "$base" "$caddy" "$channel"; do [[ -f $file ]] || die "$file is not a file"; done
[[ ${base##*/} =~ ^polyforge-base-([0-9A-Za-z.-]+)-amd64\.tar\.zst$ ]] || die 'the host image file must be named polyforge-base-VERSION-amd64.tar.zst'
[[ ${caddy##*/} =~ ^[A-Za-z0-9][A-Za-z0-9._+-]{0,119}\.tar\.zst$ ]] || die 'the Caddy image file must be NAME.tar.zst'
[[ $caddy_source =~ ^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[0-9a-f]{64}$ ]] ||
  die '--caddy-source must be REPOSITORY:TAG@sha256:DIGEST'
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd -P)
for file in "$archive" "$archive.sha256" "$manifest"; do [[ ! -e $out/$file ]] || die "$out/$file already exists"; done
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

# inspect KIND ARGS...: Node helper (no files of its own). `image KIND FILE DIR CONFIG RAW SOURCE` prints the image.json
# object of one extracted `docker save`; `channel FILE` prints channel.json as one canonical line.
read -r -d '' inspect_js <<'JS' || true
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
const [mode, ...args] = process.argv.slice(1);
const fail = message => { process.stderr.write(`package-installer: ${message}\n`); process.exit(1); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
if (mode === 'channel') {
  const { keyIdFor } = await import(process.env.PF_ENVELOPE_MJS);
  const c = JSON.parse(readFileSync(args[0], 'utf8'));
  const keys = ['channel', 'origins', 'root', 'keyId', 'publicKeyPem'];
  if (Object.keys(c).sort().join() !== [...keys].sort().join()) fail('channel.json must have exactly channel, origins, root, keyId, publicKeyPem');
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(c.channel)) fail('channel.json: invalid channel');
  if (!Array.isArray(c.origins) || c.origins.length < 1 || c.origins.length > 8 || new Set(c.origins).size !== c.origins.length) fail('channel.json: 1 to 8 distinct origins');
  for (const o of c.origins) if (typeof o !== 'string' || !/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(o) || new URL(o).origin !== o) fail(`channel.json: ${o} is not an https origin (segfetch.sh speaks https only)`);
  if (!/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(c.root)) fail('channel.json: invalid root');
  const m = /^([a-z][a-z0-9]{0,15})-[0-9a-f]{16}$/.exec(c.keyId ?? '');
  if (!m || keyIdFor(c.publicKeyPem, m[1]) !== c.keyId) fail('channel.json: keyId does not belong to publicKeyPem');
  process.stdout.write(`${JSON.stringify(Object.fromEntries(keys.map(k => [k, c[k]])))}\n`);
} else if (mode === 'image') {
  const [kind, file, dir, configPath, raw, source] = args;
  const configBytes = readFileSync(join(dir, configPath));
  const configHex = basename(configPath);
  if (sha256(configBytes) !== configHex) fail(`${basename(file)}: the config blob does not match its digest`);
  const config = JSON.parse(configBytes);
  if (config.os !== 'linux' || config.architecture !== 'amd64') fail(`${basename(file)}: not linux/amd64`);
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const manifests = index.manifests ?? [];
  if (manifests.length !== 1 || !/^sha256:[0-9a-f]{64}$/.test(manifests[0].digest ?? '') ||
      !['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(manifests[0].mediaType)) {
    fail(`${basename(file)}: index.json must name exactly one image manifest`);
  }
  const common = { file: basename(file), size: statSync(file).size, sha256: sha256(readFileSync(file)), rawSize: Number(raw),
    imageId: `sha256:${configHex}`, manifestDigest: manifests[0].digest };
  if (!Number.isSafeInteger(common.rawSize) || common.rawSize <= 0) fail('bad raw size');
  let out;
  if (kind === 'base') {
    const entrypoint = JSON.stringify(config.config?.Entrypoint ?? null);
    if (entrypoint !== '["/opt/polyforge/bootstrap/enter-station.sh"]') fail(`${basename(file)}: the entrypoint is ${entrypoint}, not /opt/polyforge/bootstrap/enter-station.sh`);
    const level = config.config?.Labels?.['ai.silgrid.polyforge.base.level'];
    if (!/^[1-9][0-9]{0,5}$/.test(level ?? '')) fail(`${basename(file)}: no label ai.silgrid.polyforge.base.level`);
    const version = /^polyforge-base-(.+)-amd64\.tar\.zst$/.exec(common.file)[1];
    if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) fail(`${common.file}: invalid version ${version}`);
    out = { version, level: Number(level), ...common };
  } else {
    out = { ...common, source };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
} else fail('usage');
JS
inspect() { PF_ENVELOPE_MJS=$here/channel/envelope.mjs node --input-type=module -e "$inspect_js" -- "$@"; }

# describe KIND FILE: the image.json object of one zstd-compressed `docker save` file, on stdout.
describe() {
  local kind=$1 file=$2 dir=$stage/$1 config raw
  mkdir "$dir"
  zstd -dcq -- "$file" | tar -xf - -C "$dir" manifest.json index.json 2>/dev/null ||
    die "${file##*/}: not a zstd-compressed image archive with manifest.json and index.json (BuildKit, or docker save of Docker 25 or later)"
  config=$(node -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1]));
    if (!Array.isArray(m) || m.length !== 1 || !/^blobs\/sha256\/[0-9a-f]{64}$/.test(m[0].Config)) process.exit(1);
    console.log(m[0].Config);' "$dir/manifest.json") || die "${file##*/}: manifest.json must hold exactly one image"
  zstd -dcq -- "$file" | tar -xf - -C "$dir" "$config" || die "${file##*/}: no $config"
  raw=$(zstd -dcq -- "$file" | wc -c)
  inspect image "$kind" "$file" "$dir" "$config" "$raw" "$caddy_source" ||
    die "${file##*/}: not a usable $kind image"
}
base_json=$(describe base "$base")
caddy_json=$(describe caddy "$caddy")
printf '{"base":%s,"caddy":%s}\n' "$base_json" "$caddy_json" > "$stage/image.json"
inspect channel "$channel" > "$stage/channel.json" || die "$channel: not a usable channel.json"

mkdir "$stage/$name"
for file in install-workstation.sh compose.linux.yaml Caddyfile.linux channel/segfetch.sh; do
  [[ -f $here/$file && ! -L $here/$file ]] || die "$file must be a regular file next to this script"
  cp -- "$here/$file" "$stage/$name/${file##*/}"
done
mv -- "$stage/image.json" "$stage/channel.json" "$stage/$name/"
cat > "$stage/$name/README.md" <<README
# Polyforge 主机安装包 $version

在 Linux amd64 机器上，于本目录运行。需要 Bash、GNU Coreutils、\`flock\`、\`curl\`、能访问本机 \`/var/run/docker.sock\` 的 Docker CLI（Docker Engine 23 或更新）和 Docker Compose v2。

\`\`\`bash
read -rsp '主机密钥: ' key; printf '\\n' >&2
printf '%s\\n' "\$key" | ./install-workstation.sh \\
  --scheme https --host office.example.com --port 8443 \\
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace --key-stdin
\`\`\`

升级已装好的主机（协议、地址、端口、绑定地址和工作空间目录沿用上次安装）：

\`\`\`bash
read -rsp '主机密钥: ' key; printf '\\n' >&2
printf '%s\\n' "\$key" | ./install-workstation.sh --upgrade --data-dir ~/polyforge/data --key-stdin
\`\`\`

- 主机镜像（HTTPS 另有 Caddy 镜像）由本目录的 \`image.json\` 按 sha256 钉住。Docker 里已有就直接用；本目录里放着同名文件时用它（离线安装）；否则用 \`segfetch.sh\` 以 10 条连接从 \`channel.json\` 的下载源分段下载，中断后重跑同一条命令接着下。校验 sha256 后 \`docker load\`，按镜像 ID 启动。\`--offline\` 只用 Docker 里已有的镜像或本目录里的文件，不联网。
- 新镜像起不来（健康检查不过）时，安装器回到上一个镜像（必要时先把 Bundle 退回原来的版本），退出码 10；Docker 里只保留当前和上一个镜像。
- \`--data-dir\`：数据目录，放主机的全部数据（会话、登录、AIHub 配置）和安装配置。重装或升级时沿用同一个目录。
- \`--workspace-dir\`：工作空间目录，挂到主机的 \`/workspace\`，每个一级子目录是一个工作空间。
- 同一台服务器上可以装多台主机：每台给自己的 \`--data-dir\`、\`--workspace-dir\` 和 \`--port\`（例如 \`~/polyforge/<名称>/data\`、\`~/polyforge/<名称>/workspace\`）。安装器在改动任何东西之前检查 \`--port\`：别的容器（在运行或已停止）发布了它、或已有程序在监听它时直接退出并说明原因。
- 主机以运行安装器的用户运行（经 sudo 时是 sudo 前的用户），工作空间目录属谁都可以；目录不存在时由安装器为这个用户新建。数据目录里的 \`station/\` 由安装器交给这个用户。
- \`--cpus N\`、\`--memory MIB\`：主机容器的资源上限；不传时沿用现有容器的上限，没有容器时取服务器的 70%。
- \`--aihub\`：主机启动后同时启动内置 AIHub，倒数第二行是 \`AIHub: running\` 或 \`AIHub: failed <代码>\`，启动失败不算安装失败；不传时保持现状。\`--aihub-owner NAME\`：内置 AIHub 管理员的显示名，默认是主机用户的用户名；重跑不传时沿用上次给过的显示名。
- \`--host\` 可以是域名、IPv4 地址或 IPv6 地址（如 \`2001:db8::1\`，方括号可带可不带）。
- 发布在非回环地址上的主机只用 HTTPS（Caddy 在前，用它的内部 CA 签证书）。HTTP 只用于回环地址（\`--bind 127.0.0.1\` 或 \`::1\`，由这台服务器上的外层代理负责 TLS），明文传输密钥和登录 Cookie。以前用 HTTP 装在非回环地址上的主机，\`--upgrade\` 时自动改为同主机、同端口的 HTTPS，数据原样保留。
- 完整说明（HTTPS 证书、外层代理、从旧版本迁移）见仓库 \`apps/workstation/README.md\`。
README
chmod 0755 "$stage/$name" "$stage/$name/install-workstation.sh" "$stage/$name/segfetch.sh"
chmod 0644 "$stage/$name/compose.linux.yaml" "$stage/$name/Caddyfile.linux" "$stage/$name/README.md" \
  "$stage/$name/image.json" "$stage/$name/channel.json"
tar --sort=name --format=ustar --mtime="@$epoch" --owner=0 --group=0 --numeric-owner \
  -C "$stage" -cf - "$name" | gzip -n -9 > "$stage/$archive"
(cd -- "$stage" && sha256sum -- "$archive") > "$stage/$archive.sha256"
sum=$(cut -d' ' -f1 < "$stage/$archive.sha256")
printf '{"schema":2,"kind":"installer","version":"%s","file":"%s","size":%s,"sha256":"%s","base":%s,"caddy":%s}\n' \
  "${version#v}" "$archive" "$(stat -c %s -- "$stage/$archive")" "$sum" "$base_json" "$caddy_json" > "$stage/$manifest"
mv -- "$stage/$archive" "$stage/$archive.sha256" "$stage/$manifest" "$out/"
cat -- "$out/$archive.sha256"
