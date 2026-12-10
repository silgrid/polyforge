#!/usr/bin/env bash
# Install or upgrade a Polyforge host on Linux: the host image (linux/amd64) under Docker Compose, with
# compose.linux.yaml and Caddyfile.linux from this directory. A host published on any address but loopback is served
# over HTTPS only, Caddy in front; plain HTTP is left to a loopback bind behind an outer proxy (README: HTTPS 与外层代理),
# and --upgrade moves an earlier HTTP install on another address to HTTPS. The host image, and for HTTPS the Caddy image, are the
# ones image.json next to this script pins by sha256: Docker already has them, they lie next to this script (an
# offline package), or segfetch.sh downloads them from the channel in channel.json (10 connections, resumable);
# each is checked against its sha256, loaded with `docker load` and run by image ID (a loaded image has no repo
# digest). The host keeps everything in two host directories: --data-dir (the installer's configuration in
# .pf-station/, the host's data in station/, the container's /var/lib/polyforge/station) and --workspace-dir (the
# container's /workspace). The host runs as root, and so does the installer (sudo is root as well), whoever owns the
# workspace directory; its HOME is /root, station/home bound there. A host that does not report healthy on a new image (stage 0 `status`,
# boot/CONTRACT.md I1.18.1) goes back to its previous image: an offline `bootloader revert` in the new image when
# its Bundle was switched, then the previous image again (exit 10). The package pins only the image (+ Caddy): the
# image carries no Bundle (seedless stage 0, boot/CONTRACT.md 附录 B), so a new host's first start downloads the
# channel's latest signed Bundle and needs the network; later starts and --upgrade keep the volume's releases.
# The proxy variables of the installer's shell go into the host (README: 代理); the kernel modules the host's container
# engine needs are loaded when this kernel ships them (README: 容器引擎, 内核模块); a new host that does not start is
# removed again, an existing one never (README: 同一台服务器上的多台主机).
set +x +v
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  printf '%s\n' 'Usage: install-workstation.sh --scheme https|http --host HOST --port PORT' \
    '       --data-dir /PATH --workspace-dir /PATH (--key KEY | --key-stdin)' \
    '       [--bind IP] [--preview-port PORT] [--image REF] [--offline]' \
    '       [--cpus N] [--memory MIB | Nm | Ng] [--aihub] [--aihub-owner NAME] [--dev]' \
    '   or: install-workstation.sh --upgrade --data-dir /PATH (--key KEY | --key-stdin)' \
    '       [--offline] [--preview-port PORT] [--cpus N] [--memory MIB | Nm | Ng] [--aihub] [--aihub-owner NAME]' \
    'HOST is a DNS name, an IPv4 literal or an IPv6 literal (brackets optional); --bind an IPv4 or IPv6 literal.' \
    'A host published on a non-loopback address is HTTPS only (Caddy in front, with its internal CA). HTTP is for a' \
    '  loopback bind (127.0.0.0/8, ::1), where an outer proxy on this server terminates TLS: it sends the key in clear text.' \
    'The host image (and for HTTPS the Caddy image) is the one image.json next to the installer pins: taken from' \
    '  Docker or from next to the installer when there, else downloaded from the channel in channel.json.' \
    '--offline uses images Docker has or files next to the installer, never the network (a new host still needs it' \
    '  once: its first start downloads the latest Bundle from the channel). --image runs a local' \
    '  image instead of the pinned host image (smoke tests). Docker Engine 23 or later is required.' \
    '--upgrade takes the scheme, host, port, bind address and workspace directory from the earlier install in' \
    '  --data-dir; an earlier HTTP install on a non-loopback address moves to HTTPS on the same host and port. A host' \
    '  that does not become healthy on a new image goes back to its previous one (exit 10).' \
    '--preview-port is the host'"'"'s preview port, where the page'"'"'s 网页 tab loads dev servers'"'"' pages (another origin than' \
    '  the host page): by default 8443 for --port 443, else --port + 1; --upgrade keeps the earlier one. Published on the' \
    '  same address as --port; a firewall, an outer proxy or an SSH tunnel must pass it too. A port another container' \
    '  or program holds refuses an install; --upgrade then goes on without one (the page opens a dev page in a page of its own).' \
    'Without --cpus or --memory the host keeps its container'"'"'s current limit, else gets 70 % of the server.' \
    'The host runs as root, so the installer runs as root (or under sudo); its HOME is /root, the data directory'"'"'s' \
    '  station/home (README: 主机用户).' \
    '--aihub starts the built-in AIHub after the install; without it the AIHub stays started or stopped as it is.' \
    '--aihub-owner names its administrator when it first starts (default: root;' \
    '  a rerun without it keeps the name an earlier run was given).' \
    '--dev makes a new host a 开发版 host (PF_STATION_DEV=1): it may pick the 开发版 update channel. The host reads it' \
    '  on its first start only; later it is changed in 设置 › 主机 › 版本, so --upgrade does not take it.'
}

die() { printf 'install-workstation: %s\n' "$1" >&2; exit 1; }

unset key PF_STATION_PASSWORD PF_STATION_ORIGIN WORKSTATION_IMAGE WORKSTATION_HTTPS_HOST WORKSTATION_PREVIEW_SITE DOCKER_CONTEXT
for var in ${!COMPOSE_@}; do unset "$var"; done

key='' scheme='' host='' port='' data_dir='' workspace_dir='' image='' offline=0 bind_override='' upgrade=0 preview_arg=''
cpus_arg='' memory_arg='' aihub=0 aihub_owner='' dev=0
declare -A seen=()
while (($#)); do
  case $1 in
    -h|--help) usage; exit 0 ;;
    # Part of the volume migration's transition code below: deleted with it.
    --mount) die '--mount was removed: put each directory under --workspace-dir (README: 迁移)' ;;
    --offline|--key-stdin|--aihub|--upgrade|--dev) ;;
    --scheme|--host|--port|--data-dir|--workspace-dir|--key|--image|--bind|--cpus|--memory|--aihub-owner|--preview-port)
      if (($# < 2)) || [[ $2 == --* ]]; then die "missing value for $1"; fi
      ;;
    *) die 'unknown argument (see --help)' ;;
  esac
  [[ ! ${seen[$1]+yes} ]] || die "repeated option: $1"
  seen[$1]=1
  case $1 in
    --offline) offline=1; shift; continue ;;
    --key-stdin) shift; continue ;;
    --aihub) aihub=1; shift; continue ;;
    --dev) dev=1; shift; continue ;;
    --upgrade) upgrade=1; shift; continue ;;
    --aihub-owner) aihub_owner=$2 ;;
    --scheme) scheme=$2 ;;
    --host) host=$2 ;;
    --port) port=$2 ;;
    --preview-port) preview_arg=$2 ;;
    --bind) bind_override=$2 ;;
    --data-dir) data_dir=$2 ;;
    --workspace-dir) workspace_dir=$2 ;;
    --key) key=$2 ;;
    --image) image=$2 ;;
    --cpus) cpus_arg=$2 ;;
    --memory) memory_arg=$2 ;;
  esac
  shift 2
done
# The host runs as root only (README: 主机用户), and so does the installer: it writes root's station/ and
# /etc/modules-load.d. Under sudo it is root all the same.
((EUID == 0)) || die '主机只用 root 运行：请用 root 或 sudo 运行安装器。这次没有改动任何东西。'

valid_path() {
  [[ $1 == /* && $1 != / && $1 != *[[:cntrl:]:]* && $1 != *//* && $1/ != */./* && $1/ != */../* ]]
}
overlap() { [[ $1 == "$2" || $1 == "$2/"* || $2 == "$1/"* ]]; }
protected=(/run /proc /sys /dev)
# canonical OPTION VALUE: the canonical path of a valid directory option, in REPLY.
canonical() {
  local system_dir
  [[ -n $2 ]] || die "$1 is required"
  valid_path "$2" || die "$1 must be a non-root absolute directory path"
  IFS= read -r -d '' REPLY < <(realpath -zm -- "$2" 2>/dev/null) || die "cannot resolve $1"
  valid_path "$REPLY" || die "invalid canonical $1"
  for system_dir in "${protected[@]}"; do
    ! overlap "$REPLY" "$system_dir" || die "$1 overlaps a protected host directory"
  done
}
# override_value NAME FILE: NAME's value in an override an earlier run wrote (yaml_path's quoting undone).
override_value() {
  local line
  line=$(grep -m1 -E "^      $1: '" -- "$2") || return 1
  line=${line#*: \'}
  line=${line%\'}
  line=${line//\'\'/\'}
  printf '%s' "${line//\$\$/\$}"
}
# Bind sources refer to the local daemon's host paths. Fix the endpoint and
# do not let a context, .env or Compose setting change the project or profiles.
docker_cli=(docker --host unix:///var/run/docker.sock)
# Test-only (like segfetch.sh's SEGFETCH_* knobs): a prefix for the Compose project and the image repositories, so
# that the real-Docker tests never touch an owner's host (test-install-workstation.sh). Hosts never set it.
name_prefix=${PF_INSTALL_TEST_NAME_PREFIX:-}
[[ $name_prefix =~ ^([a-z0-9][a-z0-9-]{0,31})?$ ]] || die 'invalid PF_INSTALL_TEST_NAME_PREFIX'
unset PF_INSTALL_TEST_NAME_PREFIX
# Test-only, the same way: a directory standing for / where the kernel modules are read and modules-load.d is written
# (proc/modules, lib/modules, etc/modules-load.d), so that the tests never touch this server's. Hosts never set it.
kmod_root=${PF_INSTALL_TEST_KMOD_ROOT:-}
[[ -z $kmod_root || ($kmod_root == /* && -d $kmod_root) ]] || die 'invalid PF_INSTALL_TEST_KMOD_ROOT'
unset PF_INSTALL_TEST_KMOD_ROOT

# The proxy (README: 代理): the proxy variables of this shell, each in both cases as it is set, go into the host's
# environment (stage 0 and stage 1 download through it, the engine gate hands it to the container engine). The
# override quotes each value; the output names them, never their values (a user:pass in one stays out of every line).
proxy_names=()
for name in http_proxy HTTP_PROXY https_proxy HTTPS_PROXY no_proxy NO_PROXY; do
  [[ -n ${!name:-} ]] || continue
  [[ ${!name} != *[[:cntrl:]]* ]] || die "$name contains a control character; fix it in this shell and rerun"
  proxy_names+=("$name")
done

# IP literals (README: Linux 安装). valid_ipv4 TEXT: a dotted-quad IPv4 address.
valid_ipv4() {
  local part
  local -a octets
  [[ $1 =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$1"
  for part in "${octets[@]}"; do ((part <= 255)) || return 1; done
}
# canonical_ipv6 TEXT: TEXT (lowercase, without brackets), an IPv6 address in hex groups (no embedded IPv4, no zone),
# written as a URL and a browser's Origin write it (RFC 5952: no leading zeros, the first longest run of two or more
# zero groups as ::), in REPLY.
canonical_ipv6() {
  local text=$1 part i best=-1 best_length=0 run=-1 length=0
  local -a groups=() left=() right=()
  [[ $text =~ ^[0-9a-f:]{2,39}$ && $text != *:::* ]] || return 1
  [[ ($text != :* || $text == ::*) && ($text != *: || $text == *::) ]] || return 1
  if [[ $text == *::* ]]; then
    [[ ${text#*::} != *::* ]] || return 1
    [[ $text == ::* ]] || IFS=: read -r -a left <<< "${text%%::*}"
    [[ $text == *:: ]] || IFS=: read -r -a right <<< "${text#*::}"
    ((${#left[@]} + ${#right[@]} <= 7)) || return 1
    groups=("${left[@]}")
    for ((i = ${#left[@]} + ${#right[@]}; i < 8; i++)); do groups+=(0); done
    groups+=("${right[@]}")
  else
    IFS=: read -r -a groups <<< "$text"
  fi
  ((${#groups[@]} == 8)) || return 1
  for i in "${!groups[@]}"; do
    [[ ${groups[i]} =~ ^[0-9a-f]{1,4}$ ]] || return 1
    groups[i]=$((16#${groups[i]}))
    if ((groups[i])); then run=-1 length=0; continue; fi
    ((run >= 0)) || run=$i
    length=$((length + 1))
    if ((length > best_length)); then best=$run best_length=$length; fi
  done
  ((best_length >= 2)) || best=-1
  REPLY=''
  for ((i = 0; i < 8; i++)); do
    if ((i == best)); then REPLY+='::' i=$((best + best_length - 1)); continue; fi
    [[ -z $REPLY || $REPLY == *:: ]] || REPLY+=':'
    printf -v part '%x' "${groups[i]}"
    REPLY+=$part
  done
}
# ip_literal TEXT: TEXT as an IPv4 or (brackets optional) IPv6 literal, IPv6 canonical, in REPLY.
ip_literal() {
  if [[ $1 == *:* ]]; then
    local text=${1,,}
    [[ $text =~ ^\[(.*)\]$ ]] && text=${BASH_REMATCH[1]}
    canonical_ipv6 "$text"
  else
    valid_ipv4 "$1" && REPLY=$1
  fi
}
# loopback IP: an address only this server reaches (127.0.0.0/8, ::1).
loopback() { [[ $1 == 127.* || $1 == ::1 ]]; }

# --upgrade: the settings of the earlier install in --data-dir. The origin (scheme, host, port) is in
# .pf-station/origin; an install made before that file existed has it only in its station container's
# PF_STATION_ORIGIN (read alone, never the key next to it). The bind address and the workspace directory are in the
# override. They then pass the same checks as given ones; an HTTP one on a non-loopback address moves to HTTPS below.
earlier_origin=''
if ((upgrade)); then
  for option in --scheme --host --port --bind --workspace-dir --image; do
    [[ ! ${seen[$option]+yes} ]] || die "--upgrade takes $option from the earlier install; leave it out"
  done
  ((!dev)) || die '--dev is for a new host only: an installed host is made 开发版 in 设置 › 主机 › 版本'
  canonical --data-dir "$data_dir"
  earlier=$REPLY/.pf-station
  [[ ! -L $earlier && -f $earlier/install.override.yaml && ! -L $earlier/install.override.yaml ]] ||
    die "--upgrade needs an earlier install in this data directory ($earlier/install.override.yaml is missing); run the full install command"
  if [[ -f $earlier/origin && ! -L $earlier/origin ]]; then
    IFS= read -r earlier_origin < "$earlier/origin" || true
  else
    earlier_hash=$(printf '%s' "$REPLY" | sha256sum)
    earlier_station=$("${docker_cli[@]}" ps -aq --filter "label=com.docker.compose.project=${name_prefix}pf-station-${earlier_hash:0:24}" \
      --filter label=com.docker.compose.service=station 2>/dev/null) || earlier_station=''
    if [[ -n $earlier_station ]]; then
      earlier_origin=$("${docker_cli[@]}" container inspect --format \
        '{{range .Config.Env}}{{if eq (index (split . "=") 0) "PF_STATION_ORIGIN"}}{{.}}{{end}}{{end}}' \
        "${earlier_station%%$'\n'*}" 2>/dev/null) || earlier_origin=''
      earlier_origin=${earlier_origin#PF_STATION_ORIGIN=}
    fi
  fi
  [[ $earlier_origin =~ ^(https?)://([a-z0-9.-]+|\[[0-9a-f:]+\])(:([0-9]{1,5}))?$ ]] ||
    die '--upgrade cannot tell the origin of the earlier install; run the full install command'
  scheme=${BASH_REMATCH[1]} host=${BASH_REMATCH[2]} port=${BASH_REMATCH[4]}
  if [[ -z $port ]]; then if [[ $scheme == https ]]; then port=443; else port=80; fi; fi
  published=$(grep -m1 -E '^      - "([0-9.]+|\[[0-9a-f:]+\]):[0-9]+:(30141|443)"$' -- "$earlier/install.override.yaml") ||
    die '--upgrade cannot read the published port of the earlier install; run the full install command'
  if [[ ! $published =~ \"([0-9.]+|\[[0-9a-f:]+\]):([0-9]+): ]] || ((10#${BASH_REMATCH[2]} != 10#$port)); then
    die '--upgrade found a published port that differs from the origin; run the full install command'
  fi
  bind_override=${BASH_REMATCH[1]}
  seen[--bind]=1
  workspace_dir=$(override_value PF_STATION_WORKSPACE_HOST "$earlier/install.override.yaml") ||
    die '--upgrade cannot read the workspace directory of the earlier install; run the full install command'
  # The earlier preview port, when it had one (an install before the preview port gets the default below).
  earlier_preview=$(override_value PF_STATION_PREVIEW_ORIGIN "$earlier/install.override.yaml") || earlier_preview=''
  [[ $earlier_preview =~ :([0-9]{1,5})$ ]] && earlier_preview=${BASH_REMATCH[1]} || earlier_preview=''
  printf 'Upgrading the host of %s (%s, workspace %s).\n' "$REPLY" "$earlier_origin" "$workspace_dir"
fi

[[ $scheme == http || $scheme == https ]] || die '--scheme must be http or https'
host=${host,,}
host=${host%.}
# An IPv6 --host is kept bare (Caddy's site address and default_sni take it so) and bracketed in the origin.
ipv6=0
if [[ $host == *:* && $host =~ ^[][0-9a-f:.]+$ ]]; then
  if ! ip_literal "$host" || [[ $REPLY == :: ]]; then
    die 'invalid IPv6 address: hex groups, brackets optional, without a zone, an embedded IPv4 address or a port'
  fi
  host=$REPLY ipv6=1
else
  [[ ${#host} -le 253 && $host =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$ ]] ||
    die '--host must be a DNS hostname, an IPv4 literal or an IPv6 literal, without a scheme or port'
  if [[ $host =~ ^[0-9.]+$ ]]; then valid_ipv4 "$host" || die 'invalid IPv4 address'; fi
fi
if [[ ! $port =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1 || 10#$port > 65535)); then
  die '--port must be between 1 and 65535'
fi
port=$((10#$port))
# HTTP publishes the station itself, HTTPS publishes the Caddy front. A loopback host stays on loopback; any other
# host listens on every interface of its family.
bind_ip=0.0.0.0
((ipv6 == 0)) || bind_ip=::
if [[ $host == localhost || $host == *.localhost ]]; then bind_ip=127.0.0.1; fi
if [[ $host == 127.* && $host =~ ^[0-9.]+$ ]] || [[ $host == ::1 ]]; then bind_ip=$host; fi
if [[ ${seen[--bind]+yes} ]]; then
  ip_literal "$bind_override" || die '--bind must be an IPv4 or IPv6 literal'
  bind_ip=$REPLY
fi
# HTTP sends the key and the session cookie in clear text: only on a loopback bind, where an outer proxy on this
# server terminates TLS (README: HTTPS 与外层代理). --upgrade moves an earlier HTTP install on another address to HTTPS
# on the same host and port; the data directory and the workspace directory stay as they are.
if [[ $scheme == http ]] && ! loopback "$bind_ip"; then
  ((upgrade)) || die "HTTP is only for a loopback --bind (127.0.0.0/8, ::1) behind an outer proxy; a host published on $bind_ip is HTTPS only: use --scheme https"
  scheme=https
fi
# The origin omits the scheme's default port, as a browser's Origin header does.
default_port=443
[[ $scheme == https ]] || default_port=80
origin=$scheme://$host
((ipv6 == 0)) || origin="$scheme://[$host]"
((port == default_port)) || origin+=":$port"
# The preview port (README: 网页标签与预览端口): the host's name on another port, published to the same container
# port beside --port, where the station serves dev pages as an origin of their own (PF_STATION_PREVIEW_ORIGIN). An
# --upgrade without --preview-port only asks for it (preview_soft): one that is taken is left out, not an error.
preview_port='' preview_soft=0
if [[ ${seen[--preview-port]+yes} ]]; then
  if [[ ! $preview_arg =~ ^[0-9]{1,5}$ ]] || ((10#$preview_arg < 1 || 10#$preview_arg > 65535)); then
    die '--preview-port must be between 1 and 65535'
  fi
  preview_port=$((10#$preview_arg))
  ((preview_port != port)) || die '--preview-port must differ from --port'
  ((preview_port != default_port)) || die "--preview-port must not be $default_port, the scheme's default port"
else
  ((upgrade)) && preview_soft=1
  if [[ -n ${earlier_preview:-} ]]; then preview_port=$((10#$earlier_preview))
  elif ((port == 443)); then preview_port=8443
  elif ((port < 65535)); then preview_port=$((port + 1))
  fi
  if [[ -n $preview_port ]] && ((preview_port == port || preview_port == default_port)); then preview_port=''; fi
fi
if [[ -n $earlier_origin && $origin != "$earlier_origin" ]]; then
  printf 'Moving the host from %s to %s: a host published on %s is HTTPS only (Caddy in front).\n' "$earlier_origin" "$origin" "$bind_ip"
fi

if [[ ${seen[--key-stdin]+yes} ]]; then
  [[ ! ${seen[--key]+yes} ]] || die 'choose either --key or --key-stdin'
  IFS= read -r key || [[ -n $key ]] || die 'no key on stdin'
fi
[[ $key =~ [^[:space:]] && $key != *[[:cntrl:]]* ]] || die 'a nonblank key without control characters is required'

if [[ ${seen[--image]+yes} ]]; then
  [[ $image =~ ^[a-z0-9][a-z0-9._:/-]*(:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$ && ${image##*:} != latest ]] ||
    die '--image requires an explicit non-latest tag or a sha256 digest'
fi

# Resource limits of the station container (README: 资源上限): --cpus whole
# CPUs from 1, --memory MiB (or with m or g) from 2048, neither above the
# server's totals, checked once Docker reports them. The client's
# resourceIssue (shared/workstation-install.ts) has the same ranges and words
# and passes plain MiB. These failures are in Chinese: the SSH install shows
# an installer failure it does not know as it is.
min_memory_mib=2048
cpus='' memory_mib=''
if [[ ${seen[--cpus]+yes} ]]; then
  if [[ ! $cpus_arg =~ ^[0-9]{1,9}$ ]] || ((10#$cpus_arg < 1)); then die 'CPU 上限须为正整数。'; fi
  cpus=$((10#$cpus_arg))
fi
if [[ ${seen[--memory]+yes} ]]; then
  [[ $memory_arg =~ ^([0-9]{1,9})([mMgG]?)$ ]] || die "内存上限须为不小于 $min_memory_mib 的整数（MiB，可加 m 或 g 后缀）。"
  memory_mib=$((10#${BASH_REMATCH[1]}))
  [[ ${BASH_REMATCH[2]} != [gG] ]] || memory_mib=$((memory_mib * 1024))
  ((memory_mib >= min_memory_mib)) || die "内存上限须为不小于 $min_memory_mib 的整数（MiB）。"
fi
# The built-in AIHub's administrator, by display name (README: 内置 AIHub). The
# SSH install passes the Mac account's full name and checks it the same way
# (shared/workstation-install.ts validAihubOwner): not blank, no control
# character, at most 256 bytes.
if [[ ${seen[--aihub-owner]+yes} ]]; then
  [[ $aihub_owner =~ [^[:space:]] && $aihub_owner != *[[:cntrl:]]* && ${#aihub_owner} -le 256 ]] ||
    die '--aihub-owner must be a nonblank name without control characters, at most 256 bytes'
fi

[[ $(uname -sm) == 'Linux x86_64' ]] || die 'the installer supports Linux amd64'
for tool in cmp docker find flock mktemp realpath sha256sum stat; do
  command -v "$tool" >/dev/null || die "required command not found: $tool"
done

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# The pinned images (README: 主机镜像): image.json next to the installer, written by package-installer.sh. It is
# trusted through the installer package itself, whose sha256 the install command checks (the client and the home
# page take it from the signed installer manifest), so the server needs no signature tool. Only the one canonical
# line package-installer.sh writes is accepted. base_* and caddy_*: file, size, sha256, rawSize, imageId (config
# digest), manifestDigest; base_version and base_level; caddy_tag from caddy_source.
hex='[0-9a-f]{64}' num='(0|[1-9][0-9]{0,15})' file_name='[A-Za-z0-9][A-Za-z0-9._+-]{0,127}'
semver='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?'
pins_pattern="^\{\"base\":\{\"version\":\"$semver\",\"level\":[1-9][0-9]{0,5},\"file\":\"$file_name\",\"size\":$num,\"sha256\":\"$hex\",\"rawSize\":$num,\"imageId\":\"sha256:$hex\",\"manifestDigest\":\"sha256:$hex\"\},\"caddy\":\{\"file\":\"$file_name\",\"size\":$num,\"sha256\":\"$hex\",\"rawSize\":$num,\"imageId\":\"sha256:$hex\",\"manifestDigest\":\"sha256:$hex\",\"source\":\"[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:$hex\"\}\}$"
# pin TEXT KEY: KEY's string or number in TEXT, in REPLY.
pin() {
  [[ $1 =~ \"$2\":(\"([^\"]*)\"|([0-9]+)) ]] || die "image.json lacks $2"
  REPLY=${BASH_REMATCH[2]}${BASH_REMATCH[3]}
}
# read_pins KIND (base or caddy): that object's fields as KIND_file, KIND_size, KIND_sha, KIND_pinid (imageId),
# KIND_manifest (manifestDigest); base_version, base_level; caddy_source and caddy_tag.
read_pins() {
  local text object
  [[ -f $here/image.json && ! -L $here/image.json && $(stat -c %s -- "$here/image.json") -le 4096 ]] ||
    die 'image.json must be next to the installer (use the installer package)'
  text=$(< "$here/image.json")
  [[ $text != *$'\n'* && $text =~ $pins_pattern ]] || die 'image.json is not the one package-installer.sh writes'
  object=${text#*\""$1"\":\{}
  object=${object%%\}*}
  if [[ $1 == base ]]; then
    pin "$object" file; base_file=$REPLY
    pin "$object" size; base_size=$REPLY
    pin "$object" sha256; base_sha=$REPLY
    pin "$object" imageId; base_pinid=$REPLY
    pin "$object" manifestDigest; base_manifest=$REPLY
    pin "$object" version; base_version=$REPLY
    pin "$object" level; base_level=$REPLY
  else
    pin "$object" file; caddy_file=$REPLY
    pin "$object" size; caddy_size=$REPLY
    pin "$object" sha256; caddy_sha=$REPLY
    pin "$object" imageId; caddy_pinid=$REPLY
    pin "$object" manifestDigest; caddy_manifest=$REPLY
    pin "$object" source; caddy_source=$REPLY
    caddy_tag=${caddy_source%@*}
    caddy_tag=${caddy_tag##*:}
  fi
}
if [[ ! ${seen[--image]+yes} ]]; then
  read_pins base
  ((base_size <= 2147483648)) || die 'image.json pins a host image larger than 2 GiB'
fi
if [[ $scheme == https ]]; then
  read_pins caddy
  ((caddy_size <= 268435456)) || die 'image.json pins a Caddy image larger than 256 MiB'
fi

canonical --data-dir "$data_dir"
data_dir=$REPLY
canonical --workspace-dir "$workspace_dir"
workspace_dir=$REPLY
! overlap "$data_dir" "$workspace_dir" || die '--data-dir and --workspace-dir must be two directories, neither inside the other'
station_dir=$data_dir/station
# q PATH: PATH quoted for a command line the user can paste.
q() { printf '%q' "$1"; }
empty_dir() { [[ -z $(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>&1) ]]; }
if [[ -e $workspace_dir || -L $workspace_dir ]]; then
  [[ -d $workspace_dir ]] || die '--workspace-dir must be a directory'
fi

engine=$("${docker_cli[@]}" info --format '{{.OSType}}/{{.Architecture}} {{.NCPU}} {{.MemTotal}} {{.ServerVersion}}' 2>/dev/null) ||
  die 'cannot reach the local Docker engine'
read -r engine total_cpus total_memory server_version <<< "$engine"
[[ $engine == linux/x86_64 || $engine == linux/amd64 ]] || die 'the Docker engine must be Linux amd64'
# The images are zstd-compressed tars, which `docker load` reads from Docker Engine 23 on (README: 主机镜像).
# Chinese, like the resource messages below: the SSH install shows it as it is.
[[ $server_version =~ ^[0-9A-Za-z.+~-]{1,64}$ ]] || server_version=unknown
if [[ ! $server_version =~ ^([0-9]{1,4})\. ]] || ((10#${BASH_REMATCH[1]} < 23)); then
  die "需要 Docker Engine 23 或更新版本（这台服务器是 $server_version）：主机镜像以 zstd 压缩，更早的 Docker 无法载入。请先升级 Docker（https://docs.docker.com/engine/install/），再重跑同一条命令。"
fi
# The engine's CPUs bound docker's --cpus; its MemTotal is /proc/meminfo's, in bytes.
[[ $total_cpus =~ ^[1-9][0-9]{0,5}$ && $total_memory =~ ^[1-9][0-9]{0,18}$ ]] || die '无法从 Docker 读取服务器的 CPU 核数和内存总量。'
total_memory_mib=$((total_memory / 1048576))
if [[ -n $cpus ]] && ((cpus > total_cpus)); then die "CPU 上限须为 1 到 $total_cpus 之间的整数。"; fi
if [[ -n $memory_mib ]]; then
  ((total_memory_mib >= min_memory_mib)) || die "内存只有 $total_memory_mib MiB，不够设置上限（至少 $min_memory_mib MiB）。"
  ((memory_mib <= total_memory_mib)) || die "内存上限须为 $min_memory_mib 到 $total_memory_mib 之间的整数（MiB）。"
fi
"${docker_cli[@]}" compose version >/dev/null 2>&1 || die 'Docker Compose v2 is required'

# The project name derives from the data directory, so a rerun reuses the
# project. Installers before v0.3.0 used pf-ws-<same hash>.
project_hash=$(printf '%s' "$data_dir" | sha256sum)
project=${name_prefix}pf-station-${project_hash:0:24}

# The published port (README: 同一台服务器上的多台主机): before anything changes, refuse a --port another container publishes — of any
# project, running or stopped (a stopped host takes it back when it starts) and whatever address it binds — or, where
# ss is installed, one something else listens on. This project's own containers may hold it (a rerun, an upgrade).
# Projects of the installers before v0.3.0 (pf-ws-*) are left out: this data directory's is retired below, port and
# all. Transition code: that exclusion goes with the retirement, when v0.3.0 is formally released. Chinese, like the
# resource messages: the SSH install shows it as it is.
port_ids=$("${docker_cli[@]}" ps -aq 2>/dev/null) || die '无法列出现有的容器，检查不了端口是否被占用。'
port_bindings=''
if [[ -n $port_ids ]]; then
  # A container gone between the two calls only drops out of the answer.
  # shellcheck disable=SC2016,SC2086 # a Go template; one container ID per word
  port_bindings=$("${docker_cli[@]}" container inspect --format \
    '{{index .Config.Labels "com.docker.compose.project"}}|{{.Name}}|{{range $p, $b := .HostConfig.PortBindings}}{{range $b}} {{.HostPort}}{{end}}{{end}} ' \
    $port_ids 2>/dev/null) || true
fi
# taken PORT: whether PORT is another's to publish — another project's container or, unless this project's own
# container holds it, a listener ss reports — with the reason in REPLY.
taken() {
  local owner name ports own=0
  REPLY=''
  while IFS='|' read -r owner name ports; do
    [[ $ports == *" $1 "* && $owner != pf-ws-* ]] || continue
    if [[ $owner == "$project" ]]; then own=1; continue; fi
    REPLY="已被${owner:+ Compose 项目 $owner 的}容器 ${name#/} 占用（不论它是否在运行）"
    return 0
  done <<< "$port_bindings"
  if ((!own)) && command -v ss >/dev/null && [[ -n $(ss -tln "sport = :$1" 2>/dev/null | tail -n +2) ]]; then
    REPLY="已有程序在监听（用 ss -tlnp 'sport = :$1' 查看）"
    return 0
  fi
  return 1
}
if taken "$port"; then die "端口 $port $REPLY，请换一个 --port。这次没有改动任何东西。"; fi
if [[ -n $preview_port ]] && taken "$preview_port"; then
  ((preview_soft)) || die "预览端口 $preview_port $REPLY，请用 --preview-port 换一个（或换一个 --port）。这次没有改动任何东西。"
  printf '预览端口 %s %s：这次升级不发布预览端口，网页标签改为在新页面打开开发页；要用网页标签，换一个空闲端口重跑 --upgrade --preview-port <端口>。\n' \
    "$preview_port" "$REPLY"
  preview_port=''
fi
preview_origin=''
if [[ -n $preview_port ]]; then
  preview_origin=$scheme://$host
  ((ipv6 == 0)) || preview_origin="$scheme://[$host]"
  preview_origin+=":$preview_port"
fi

mkdir -p -- "$data_dir" 2>/dev/null || die 'cannot create the data directory'
[[ -O $data_dir && $(stat -c '%a' -- "$data_dir") == 700 ]] || die 'the data directory must be owned by the installer user with mode 0700'
{ exec 9<"$data_dir"; } 2>/dev/null || die 'cannot open the data directory for locking'
flock -n 9 2>/dev/null || die 'another install holds the data directory lock'
# station/ is handed to the host user below, whoever owns it now.
if [[ -e $station_dir || -L $station_dir ]]; then
  [[ -d $station_dir && ! -L $station_dir ]] || die "$station_dir must be a directory, not a symbolic link"
fi
# The host runs as root (README: 主机用户). Who owns the workspace directory
# does not matter; what the host writes there is root's. A missing workspace
# directory is created now; an existing one keeps its owner.
target=0:0
if [[ ! -e $workspace_dir ]]; then
  mkdir -p -- "$workspace_dir" 2>/dev/null || die 'cannot create the workspace directory'
  chmod 0750 -- "$workspace_dir"
fi
# label UID:GID: root, or `uid U gid G`.
label() { if [[ ${1%:*} == 0 ]]; then printf root; else printf 'uid %s gid %s' "${1%:*}" "${1#*:}"; fi; }
ws_owner=$(stat -c %u:%g -- "$workspace_dir") || die 'cannot read the owner of the workspace directory'
# The built-in AIHub's administrator when it first starts (README: 内置 AIHub):
# root, and the display name --aihub-owner gives instead. A rerun without
# --aihub-owner keeps the name an earlier run was given (one other than that
# run's login): the administrator keeps its own once made, and a changed
# override would make Compose recreate the station and cut its sessions.
owner_login=root
owner_name=${aihub_owner:-$owner_login}
previous_override=$data_dir/.pf-station/install.override.yaml
if [[ ! ${seen[--aihub-owner]+yes} && ! -L $data_dir/.pf-station && -f $previous_override && ! -L $previous_override ]] &&
   previous_name=$(override_value PF_STATION_OWNER_NAME "$previous_override") &&
   previous_login=$(override_value PF_STATION_OWNER_LOGIN "$previous_override") &&
   [[ $previous_name != "$previous_login" && $previous_name =~ [^[:space:]] && $previous_name != *[[:cntrl:]]* &&
      ${#previous_name} -le 256 ]]; then
  owner_name=$previous_name
fi
# The proxy variables an earlier run passed in and this shell does not set (README: 代理): this run drops them, and
# Compose recreates the station without them; a line names them (never their values).
proxy_dropped=()
if [[ ! -L $data_dir/.pf-station && -f $previous_override && ! -L $previous_override ]]; then
  for name in http_proxy HTTP_PROXY https_proxy HTTPS_PROXY no_proxy NO_PROXY; do
    if [[ -z ${!name:-} ]] && grep -q -- "^      $name: " "$previous_override"; then proxy_dropped+=("$name"); fi
  done
fi
# 对外访问's default tailnet machine name is polyforge-<this server's name> (README: 对外访问): the first label of
# `uname -n`, lowercased, anything but a-z 0-9 - turned into -, runs of - folded, - trimmed at both ends, at most 53
# characters. Nothing is passed when nothing is left; the host then defaults to polyforge.
machine_name=$(uname -n 2>/dev/null) || machine_name=''
machine_name=${machine_name%%.*}
machine_name=${machine_name,,}
machine_name=${machine_name//[^a-z0-9-]/-}
while [[ $machine_name == *--* ]]; do machine_name=${machine_name//--/-}; done
machine_name=${machine_name#-}
machine_name=${machine_name:0:53}
machine_name=${machine_name%-}

# An absent --cpus or --memory keeps the limit of this project's station
# container, so one changed with docker update survives a reinstall or an
# upgrade (CPUs capped at the engine's); without one, 70 % of the server,
# rounded down: CPUs at least 1, memory taken in whole MiB first and at least
# 2048 MiB, as defaultResources in the client.
nano_cpus=0 memory_bytes=0
if [[ -z $cpus || -z $memory_mib ]]; then
  stations=$("${docker_cli[@]}" ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=station 2>/dev/null) || die '无法列出现有的主机容器，读不到它的资源上限。'
  if [[ -n $stations ]]; then
    limits=$("${docker_cli[@]}" container inspect --format '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}' \
      "${stations%%$'\n'*}" 2>/dev/null) || die '无法读取现有主机容器的资源上限。'
    read -r nano_cpus memory_bytes <<< "$limits"
    [[ $nano_cpus =~ ^[0-9]{1,18}$ && $memory_bytes =~ ^[0-9]{1,18}$ ]] || die '无法读取现有主机容器的资源上限。'
  fi
fi
if [[ -z $cpus ]] && ((nano_cpus > 0)); then
  # In hundredths of a CPU: Compose computes NanoCpus in float32 (22 CPUs
  # become 22000001024), and the override must repeat the value it wrote.
  centi_cpus=$(((nano_cpus + 5000000) / 10000000))
  ((centi_cpus >= 1)) || centi_cpus=1
  ((centi_cpus <= total_cpus * 100)) || centi_cpus=$((total_cpus * 100))
  cpus=$((centi_cpus / 100))
  if ((centi_cpus % 100)); then
    printf -v fraction '%02d' $((centi_cpus % 100))
    cpus+=.${fraction%0}
  fi
elif [[ -z $cpus ]]; then
  cpus=$((total_cpus * 7 / 10))
  ((cpus >= 1)) || cpus=1
fi
if [[ -z $memory_mib ]] && ((memory_bytes >= 1048576)); then
  memory_mib=$((memory_bytes / 1048576))
elif [[ -z $memory_mib ]]; then
  memory_mib=$((total_memory_mib * 7 / 10))
  ((memory_mib >= min_memory_mib)) || memory_mib=$min_memory_mib
fi

config=$data_dir/.pf-station
[[ ! -L $config ]] || die 'installer directory must not be a symlink'
mkdir -p -- "$config" 2>/dev/null || die 'cannot create the installer directory'
[[ -O $config && $(stat -c '%a' -- "$config") == 700 ]] || die 'installer directory must be owned by the installer user with mode 0700'
stage=$(mktemp -d -- "$config/stage.XXXXXXXX") || die 'cannot create private staging directory'
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Images (README: 主机镜像). Docker reports a loaded image under the ID its image store uses: the classic store the
# config digest (imageId), the containerd store the manifest digest (manifestDigest); either pin finds it.
# local_image REF...: `ID OS/ARCH` of the first REF Docker has, in REPLY.
local_image() {
  local ref
  for ref; do
    if REPLY=$("${docker_cli[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$ref" 2>/dev/null); then return 0; fi
  done
  return 1
}
downloads=$config/downloads
origins=() channel_root=''
# read_channel: origins and root of channel.json next to the installer (boot/CONTRACT.md I6.2, the canonical line
# package-installer.sh writes); segfetch.sh speaks https only.
read_channel() {
  local text list origin
  [[ -f $here/channel.json && ! -L $here/channel.json && $(stat -c %s -- "$here/channel.json") -le 8192 ]] ||
    die 'channel.json must be next to the installer (use the installer package)'
  [[ -f $here/segfetch.sh && ! -L $here/segfetch.sh ]] || die 'segfetch.sh must be next to the installer (use the installer package)'
  text=$(< "$here/channel.json")
  [[ $text != *$'\n'* && $text =~ ^\{\"channel\":\"[a-z][a-z0-9-]{0,31}\",\"origins\":\[([^]]+)\],\"root\":\"(/([a-z0-9_-]+/)*[a-z0-9_-]+)\",\"keyId\":\"[a-z][a-z0-9]{0,15}-[0-9a-f]{16}\",\"publicKeyPem\":\"[^\"]+\"\}$ ]] ||
    die 'channel.json is not the one package-installer.sh writes'
  list=${BASH_REMATCH[1]} channel_root=${BASH_REMATCH[2]}
  IFS=, read -r -a origins <<< "$list"
  ((${#origins[@]} >= 1 && ${#origins[@]} <= 8)) || die 'channel.json must list 1 to 8 origins'
  for origin in "${!origins[@]}"; do
    [[ ${origins[origin]} =~ ^\"(https://[a-z0-9.-]+(:[0-9]{1,5})?)\"$ ]] || die 'channel.json origins must be https origins'
    origins[origin]=${BASH_REMATCH[1]}
  done
}
# obtain LABEL FILE SIZE SHA256 CHANNEL_DIR MAX_BYTES IMAGE_ID MANIFEST_DIGEST TAG: the pinned image in Docker,
# tagged TAG; its `ID OS/ARCH` in REPLY. When Docker lacks it: the file next to the installer (an
# offline package; size and sha256 checked here) or segfetch.sh's download into .pf-station/downloads (10
# connections, resumable by a rerun, size and sha256 checked by segfetch.sh); then `docker load` and the pin again.
obtain() {
  local label=$1 file=$2 size=$3 sha=$4 dir=$5 max=$6 id=$7 manifest=$8 tag=$9 source reason avail need origin
  local -a urls=()
  if ! local_image "$id" "$manifest"; then
    if [[ -f $here/$file && ! -L $here/$file ]]; then
      source=$here/$file
      printf 'Checking the %s %s next to the installer...\n' "$label" "$file"
      [[ $(stat -c %s -- "$source") == "$size" && $(sha256sum < "$source") == "$sha "* ]] ||
        die "$file next to the installer is not the pinned $label (its size or sha256 differs); remove it to download"
    else
      ((offline == 0)) || die "the $label is neither in Docker nor next to the installer (--offline): $file"
      ((${#origins[@]})) || read_channel
      command -v curl >/dev/null || die 'required command not found: curl (it downloads the images)'
      mkdir -p -- "$downloads" 2>/dev/null || die "cannot create $downloads"
      chmod 0700 -- "$downloads" || die "cannot create $downloads"
      # The parts and the joined file sit side by side before the rename.
      need=$((2 * size / 1024 + 65536))
      avail=$(df -Pk -- "$downloads" 2>/dev/null | awk 'NR == 2 { print $4 }') || avail=''
      if [[ $avail =~ ^[0-9]+$ ]] && ((avail < need)); then
        die "not enough free space in $downloads for the $label: the download needs $((need / 1024)) MiB"
      fi
      for origin in "${origins[@]}"; do urls+=("$origin$channel_root/$dir/$file"); done
      printf 'Downloading the %s %s (%s MB, 10 connections)...\n' "$label" "$file" "$((size / 1000000))"
      if ! (sh "$here/segfetch.sh" --max-size "$max" "$size" "$sha" "$downloads/$file" "${urls[@]}" 2>&1 >/dev/null) |
           tee -- "$stage/segfetch.log" >&2; then
        reason=$(tail -n 1 -- "$stage/segfetch.log")
        [[ $reason =~ ^[a-z0-9-]{1,64}$ ]] || reason=download-failed
        die "downloading the $label failed ($reason); rerun the same command to resume"
      fi
      source=$downloads/$file
    fi
    printf 'Loading the %s into Docker...\n' "$label"
    "${docker_cli[@]}" image load --input "$source" >/dev/null 2>&1 || die "docker load of the $label failed"
    if [[ $source == "$downloads/"* ]]; then rm -f -- "$source"; rmdir -- "$downloads" 2>/dev/null || true; fi
    local_image "$id" "$manifest" || die "the loaded $label is not the pinned image $id"
  fi
  [[ $REPLY =~ ^(sha256:[a-f0-9]{64})\ linux/amd64$ ]] || die "the $label must be Linux amd64"
  "${docker_cli[@]}" image tag "${BASH_REMATCH[1]}" "$tag" >/dev/null 2>&1 || die "cannot tag the $label as $tag"
}
image_repo=${name_prefix}polyforge-base caddy_repo=${name_prefix}polyforge-caddy
if [[ ${seen[--image]+yes} ]]; then
  local_image "$image" || die 'the --image image is not in Docker: --image runs a local image and never pulls'
else
  obtain 'host image' "$base_file" "$base_size" "$base_sha" base/amd64 2147483648 "$base_pinid" "$base_manifest" \
    "$image_repo:$base_version"
  printf 'Host image: %s (base level %s, image %s)\n' "$base_version" "$base_level" "${REPLY:7:12}"
fi
[[ $REPLY =~ ^(sha256:[a-f0-9]{64})\ linux/amd64$ ]] || die 'workstation image must be Linux amd64'
image_id=${BASH_REMATCH[1]}
# Its entrypoint gives root the passwd home HOME (/root) and starts the container engine's gate; an image without it
# would run `bootloader boot` straight away. (Docker 29 fails this template for an image without an entrypoint, which
# then reads as none.)
entrypoint=$("${docker_cli[@]}" image inspect --format '{{json .Config.Entrypoint}}' "$image_id" 2>/dev/null) || entrypoint=null
[[ $entrypoint == '["/opt/polyforge/bootstrap/enter-station.sh"]' ]] ||
  die 'the workstation image has no enter-station.sh entrypoint; use the image of this installer version'
caddy_id=''
if [[ $scheme == https ]]; then
  obtain 'HTTPS front image (Caddy)' "$caddy_file" "$caddy_size" "$caddy_sha" deps/amd64 268435456 "$caddy_pinid" \
    "$caddy_manifest" "$caddy_repo:$caddy_tag"
  caddy_id=${REPLY%% *}
fi

files=(compose.linux.yaml Caddyfile.linux)
for file in "${files[@]}"; do
  [[ -f $here/$file && ! -L $here/$file ]] || die "$file must be next to the installer"
  cp -- "$here/$file" "$stage/$file" || die "cannot stage $file"
done
chmod 600 -- "$stage/compose.linux.yaml" "$stage/Caddyfile.linux"
caddy_sum=$(sha256sum < "$stage/Caddyfile.linux")

# Compose interpolates dollar signs even inside YAML single quotes.
yaml_path() {
  local value=${1//\$/\$\$}
  printf "'%s'" "${value//\'/\'\'}"
}
# The bind address as Compose's short port syntax takes it: an IPv6 one in brackets.
published_ip=$bind_ip
[[ $bind_ip != *:* ]] || published_ip="[$bind_ip]"
# write_override CADDY_IMAGE_ID [previous]: the override into the staging directory. The Caddy service runs the pinned
# image by ID (compose.linux.yaml names no image Docker would have to pull). `previous` (roll_back) leaves HOME=/root
# and the station/home:/root bind out: the previous image may be dev.31's, whose station takes a HOME outside the state
# directory for an outdated image (station-preflight.ts) and locks its settings; with the image's own HOME (that same
# directory, /var/lib/polyforge/station/home) it runs as dev.31's root host did. PF_STATION_USER=0:0 and IS_SANDBOX stay.
write_override() {
local home_binds=1
[[ ${2-} != previous ]] || home_binds=0
{
  printf '%s\n' 'services:' '  station:' '    platform: linux/amd64'
  # Started as root, as on the Mac; the image's entrypoint stays root (PF_STATION_USER below).
  printf '%s\n' '    user: "0:0"'
  # Swap is capped with memory: no swap beyond the limit, so a host past it
  # loses a process (README: 资源上限) instead of slowing down.
  printf '    cpus: %s\n    mem_limit: %sm\n    memswap_limit: %sm\n' "$cpus" "$memory_mib" "$memory_mib"
  printf '%s\n' '    environment:'
  printf '      PF_STATION_WORKSPACE_HOST: %s\n' "$(yaml_path "$workspace_dir")"
  # Where the settings page says the built-in AIHub keeps its data, and its
  # administrator (yaml_path quotes any text). Without PF_STATION_AIHUB_DEFAULT
  # a Linux host's AIHub is off until --aihub or the settings page start it.
  printf '      PF_STATION_STATE_HOST: %s\n' "$(yaml_path "$station_dir")"
  printf '      PF_STATION_OWNER_LOGIN: %s\n' "$(yaml_path "$owner_login")"
  printf '      PF_STATION_OWNER_NAME: %s\n' "$(yaml_path "$owner_name")"
  if [[ -n $machine_name ]]; then printf '      PF_STATION_MACHINE_NAME: %s\n' "$(yaml_path "$machine_name")"; fi
  # The host user, root (README: 主机用户). Claude Code refuses to bypass
  # permissions as root unless IS_SANDBOX is set; the host's Claude sessions do.
  printf '      PF_STATION_USER: "%s"\n' "$target"
  printf '      IS_SANDBOX: "1"\n'
  # A 开发版 host: the station writes it into components/host-info.json on its first start and reads the file after.
  if ((dev)); then printf '      PF_STATION_DEV: "1"\n'; fi
  # HOME is root's own /root, bound below to station/home: the same directory the image's HOME names
  # (/var/lib/polyforge/station/home), so paths written either way keep working. Only home is bound there, not all of
  # station/ (the AIHub's data, the container engine's, the host's components stay out of ~).
  if ((home_binds)); then printf '      HOME: /root\n'; fi
  if [[ -n $preview_origin ]]; then printf '      PF_STATION_PREVIEW_ORIGIN: %s\n' "$(yaml_path "$preview_origin")"; fi
  for name in "${proxy_names[@]}"; do printf '      %s: %s\n' "$name" "$(yaml_path "${!name}")"; done
  # The host's port first: an older installer's --upgrade reads the first published port as the host's.
  if [[ $scheme == http ]]; then
    printf '    ports:\n      - "%s:%s:30141"\n' "$published_ip" "$port"
    if [[ -n $preview_port ]]; then printf '      - "%s:%s:30141"\n' "$published_ip" "$preview_port"; fi
  fi
  printf '%s\n' '    volumes:'
  local -a override_binds=("$station_dir:/var/lib/polyforge/station")
  if ((home_binds)); then override_binds+=("$station_dir/home:/root"); fi
  override_binds+=("$workspace_dir:/workspace")
  for bind in "${override_binds[@]}"; do
    printf '      - type: bind\n        source: %s\n        target: %s\n        bind:\n          create_host_path: false\n' \
      "$(yaml_path "${bind%:*}")" "${bind##*:}"
  done
  if [[ $scheme == https ]]; then
    # A changed Caddyfile changes this label, so Compose replaces the front.
    printf '%s\n' '  caddy:' "    image: $1" '    platform: linux/amd64' '    labels:'
    printf '      io.polyforge.station.caddyfile-sha256: "%s"\n' "${caddy_sum%% *}"
    printf '    ports:\n      - "%s:%s:443"\n' "$published_ip" "$port"
    if [[ -n $preview_port ]]; then printf '      - "%s:%s:8443"\n' "$published_ip" "$preview_port"; fi
  fi
} > "$stage/install.override.yaml"
}
write_override "$caddy_id"
# The origin, for --upgrade.
printf '%s\n' "$origin" > "$stage/origin"
files+=(install.override.yaml origin)

preview_site=$host:8443
((ipv6 == 0)) || preview_site="[$host]:8443"
export WORKSTATION_IMAGE="$image_id" PF_STATION_ORIGIN="$origin" WORKSTATION_HTTPS_HOST="$host" WORKSTATION_PREVIEW_SITE="$preview_site"
profiles=()
services=(station)
if [[ $scheme == https ]]; then
  profiles=(--profile https)
  services+=(caddy)
fi
compose() {
  local dir=$1
  shift
  "${docker_cli[@]}" compose --project-name "$project" --project-directory "$dir" --env-file /dev/null \
    -f "$dir/compose.linux.yaml" -f "$dir/install.override.yaml" "${profiles[@]}" "$@"
}
PF_STATION_PASSWORD=config-check-only compose "$stage" config --quiet >/dev/null 2>&1 ||
  die 'Compose configuration rejected (requires Docker Compose v2)'

# listing ARGS...: one Docker listing into the array `listed`, or stop.
listing() {
  local out
  out=$("${docker_cli[@]}" "$@" 2>/dev/null) || die 'cannot list Docker resources for the old installation check'
  listed=()
  [[ -z $out ]] || readarray -t listed <<< "$out"
}
# as_root OPTION... -- ARG...: a one-off root container of the host image
# without network (`-v` takes host paths, which never contain a colon), so
# changing owners needs no sudo on the host. Its init passes a signal the
# Docker client forwards (Ctrl-C) to the helper's whole process group.
as_root() {
  local -a options=()
  while [[ $1 != -- ]]; do options+=("$1"); shift; done
  shift
  "${docker_cli[@]}" run --rm --pull=never --network none --user 0:0 --init -e TINI_KILL_PROCESS_GROUP=1 \
    "${options[@]}" "$image_id" "$@"
}
# hand_station: station/ to root with mode 0700. One that belongs to someone
# else (the copy of old volumes) is handed over with its content, once: later
# runs find it root's and leave its content alone. The container engine's
# data (containers/home and containers/lib: root's, image layers with their own
# owners, the engine gate's) is left as it is.
hand_station() {
  local was empty=1
  chmod 0700 -- "$station_dir" 2>/dev/null || true
  was=$(stat -c %u:%g -- "$station_dir")
  [[ $was != "$target" || $(stat -c %a -- "$station_dir") != 700 ]] || return 0
  empty_dir "$station_dir" || empty=0
  # shellcheck disable=SC2016 # Expanded by the helper's shell.
  as_root --entrypoint sh -v "$station_dir:/target" -- \
    -c 'find "$2" \( -path "$2/containers/home" -o -path "$2/containers/lib" \) -prune -o -exec chown -h "$1" {} + && chmod 0700 "$2"' \
    hand "$target" /target \
    >/dev/null 2>&1 || die "cannot hand $station_dir to root"
  if [[ $was != "$target" ]] && ((!empty)); then
    printf 'Handed %s and its content to root (it belonged to uid %s gid %s).\n' "$station_dir" "${was%:*}" "${was#*:}"
  fi
}

# Transition code: installs from v0.3.0-dev builds before the two host
# directories kept the host's data in this project's Compose volumes `state`
# and `workspace`, with workspaces outside the volume bound by --mount. Copy
# both volumes into the two directories once, keep the volumes and tell how to
# remove them. Delete after the first formal v0.3.0 tag is released and every
# owner machine has migrated (README.md, 迁移).
migrated=$config/migrated.json
listing volume ls -q --filter "label=com.docker.compose.project=$project"
old_state=- old_workspace=-
for volume in "${listed[@]}"; do
  role=$("${docker_cli[@]}" volume inspect --format '{{index .Labels "com.docker.compose.volume"}}' "$volume" 2>/dev/null) ||
    die "cannot inspect the old volume $volume"
  case $role in
    state) old_state=$volume ;;
    workspace) old_workspace=$volume ;;
  esac
done
old_volumes=()
for volume in "$old_state" "$old_workspace"; do [[ $volume == - ]] || old_volumes+=("$volume"); done
# The migration helper as one bash program run by as_root. Phases: `check`
# (read only: name conflicts and free space) and `copy` (state volume to
# station.migrating, verified, renamed to station, handed to the host user
# afterwards like any station/; workspace volume entries to
# .polyforge-migrating/copy, verified, given to the host user, renamed to
# .polyforge-migrating/ready, then each into the workspace directory; then the
# migrated.json marker). Each
# step is redone or skipped by what exists, so a rerun continues after any
# interruption. Sockets are not copied. Exit 3: refused with a message.
read -r -d '' migrate_program <<'MIGRATE' || true
set -euo pipefail
shopt -s nullglob dotglob
umask 077
export LC_ALL=C
phase=$1 old_state=$2 old_workspace=$3 data=$4 workspace=$5 owner=$6 user=$7 marker=$8 record=$9
shift 9
declare -A mounted=()
for name; do mounted[$name]=1; done
refuse() { printf 'install-workstation: %s\n' "$1" >&2; shift; printf '%s\n' "$@" >&2; exit 3; }
stage=$workspace/.polyforge-migrating
# tree PATH: entries (no sockets) with type, size, mode, owner and link target,
# then the SHA-256 of every regular file. Directory sizes depend on the file system.
tree() {
  { find "$1" ! -type s ! -type d -printf '%P\t%y\t%s\t%m\t%U:%G\t%l\n'
    find "$1" -type d -printf '%P\td\t-\t%m\t%U:%G\t\n'; } | sort
  if [[ -d $1 && ! -L $1 ]]; then (cd -- "$1" && find . -type f -print0 | sort -z | xargs -0r sha256sum --)
  elif [[ -f $1 && ! -L $1 ]]; then sha256sum < "$1"
  fi
}
copy_verified() {
  cp -a -- "$1" "$2"
  find "$2" -type s -delete
  cmp -s <(tree "$1") <(tree "$2") || refuse "the copy of $1 differs from its source; nothing was renamed, rerun to copy again"
}
# Entries of the old workspace volume to move: not the mount point of an old
# --mount bind, not an empty directory whose name the workspace directory has.
picked=() conflicts=()
if [[ -d $stage/ready ]]; then
  for path in "$stage/ready"/*; do
    name=${path##*/}
    if [[ -e $workspace/$name || -L $workspace/$name ]]; then conflicts+=("$name"); else picked+=("$name"); fi
  done
elif [[ $old_workspace != - ]]; then
  for path in "$old_workspace"/*; do
    name=${path##*/}
    [[ ! ${mounted[$name]+yes} ]] || continue
    if [[ -e $workspace/$name || -L $workspace/$name ]]; then
      if [[ -d $path && ! -L $path && -z $(find "$path" -mindepth 1 -maxdepth 1 -print -quit) ]]; then continue; fi
      conflicts+=("$name")
    else
      picked+=("$name")
    fi
  done
fi
if ((${#conflicts[@]})); then
  refuse 'the old workspace volume and --workspace-dir both have these names; rename or move the ones in --workspace-dir and rerun:' \
    "${conflicts[@]/#/  }"
fi
copy_state=0
if [[ $old_state != - && ! -e $data/station ]]; then copy_state=1; fi
if [[ $phase == check ]]; then
  # Free space: what is still to be copied, per file system.
  need_data=0 need_workspace=0
  if ((copy_state)); then need_data=$(du -sk -- "$old_state" | cut -f1); fi
  if [[ ! -d $stage/ready ]] && ((${#picked[@]})); then
    need_workspace=$(cd -- "$old_workspace" && du -skc -- "${picked[@]}" | tail -n1 | cut -f1)
  fi
  free() { df -Pk -- "$1" | tail -n1 | tr -s ' ' | cut -d' ' -f4; }
  if [[ $(stat -c %d -- "$data") == "$(stat -c %d -- "$workspace")" ]]; then
    ((need_data + need_workspace < $(free "$data"))) ||
      refuse "not enough free space: the migration copies $((need_data + need_workspace)) KiB next to $data"
  else
    ((need_data < $(free "$data"))) || refuse "not enough free space: the migration copies $need_data KiB into $data"
    ((need_workspace < $(free "$workspace"))) || refuse "not enough free space: the migration copies $need_workspace KiB into $workspace"
  fi
  exit 0
fi
if ((copy_state)); then
  rm -rf -- "$data/station.migrating"
  copy_verified "$old_state" "$data/station.migrating"
  sync -f -- "$data/station.migrating"
  mv -T -- "$data/station.migrating" "$data/station"
  sync -f -- "$data"
fi
if [[ ! -d $stage/ready ]] && ((${#picked[@]})); then
  rm -rf -- "$stage"
  mkdir -m 0700 -- "$stage" "$stage/copy"
  for name in "${picked[@]}"; do copy_verified "$old_workspace/$name" "$stage/copy/$name"; done
  chown -R -h -- "$user" "$stage/copy"
  sync -f -- "$stage"
  mv -T -- "$stage/copy" "$stage/ready"
fi
for name in "${picked[@]}"; do mv -T -- "$stage/ready/$name" "$workspace/$name"; done
sync -f -- "$workspace"
printf '%s\n' "$record" > "$marker.new"
chown -- "$owner" "$marker.new"
sync -f -- "$marker.new"
mv -T -- "$marker.new" "$marker"
rm -rf -- "$stage"
MIGRATE
# migrate PHASE: run the helper with the old volumes and both directories.
migrate() {
  local writable=:ro state_arg=- workspace_arg=- record
  local -a helper_mounts=()
  [[ $1 == check ]] || writable=''
  if [[ $old_state != - ]]; then helper_mounts+=(-v "$old_state:/old/state:ro,nocopy"); state_arg=/old/state; fi
  if [[ $old_workspace != - ]]; then helper_mounts+=(-v "$old_workspace:/old/workspace:ro,nocopy"); workspace_arg=/old/workspace; fi
  helper_mounts+=(-v "$data_dir:/data$writable" -v "$workspace_dir:/workspace$writable")
  record=$(printf '"%s",' "${old_volumes[@]}")
  record="{\"schema\":1,\"volumes\":[${record%,}]}"
  as_root --name "$project-migrate" --entrypoint bash "${helper_mounts[@]}" -- -c "$migrate_program" migrate "$1" \
    "$state_arg" "$workspace_arg" /data /workspace "$(id -u):$(id -g)" "$target" /data/.pf-station/migrated.json "$record" \
    "${mount_names[@]}"
}
# A helper left running by an installer killed with its Docker client
# finishes first; it may complete the migration itself.
if ((${#old_volumes[@]})) &&
   "${docker_cli[@]}" container inspect --format '{{.State.Status}}' "$project-migrate" >/dev/null 2>&1; then
  printf 'Waiting for the migration helper of an interrupted run to finish...\n'
  "${docker_cli[@]}" wait "$project-migrate" >/dev/null 2>&1 || true
  "${docker_cli[@]}" rm --force "$project-migrate" >/dev/null 2>&1 || true
fi
if ((${#old_volumes[@]})) && [[ ! -e $migrated ]]; then
  # The old station's --mount binds: each source must already be the
  # workspace of the same name in --workspace-dir, or be gone with that
  # workspace in place (moved by hand after the old install).
  listing ps -aq --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station
  mount_names=() moves=() parents=()
  for id in "${listed[@]}"; do
    binds=$("${docker_cli[@]}" container inspect --format \
      '{{range .Mounts}}{{if eq .Type "bind"}}{{.Destination}}{{"\t"}}{{.Source}}{{"\n"}}{{end}}{{end}}' "$id" 2>/dev/null) ||
      die 'cannot inspect the old station container'
    while IFS=$'\t' read -r dest source; do
      [[ $dest =~ ^/workspace/([^/]+)$ ]] || continue
      name=${BASH_REMATCH[1]}
      mount_names+=("$name")
      if [[ -e $source ]]; then
        [[ $(realpath -e -- "$source") == "$workspace_dir/$name" ]] && continue
      elif [[ -d $workspace_dir/$name ]]; then
        continue
      fi
      moves+=("  mv -T -- $(q "$source") $(q "$workspace_dir/$name")")
      parents+=("${source%/*}:${source##*/}:$name")
    done <<< "$binds"
  done
  if ((${#moves[@]})); then
    printf 'install-workstation: the old install binds these workspaces from outside --workspace-dir; move them and rerun:\n' >&2
    printf '%s\n' "${moves[@]}" >&2
    parent=${parents[0]%%:*}
    for entry in "${parents[@]}"; do
      IFS=: read -r dir base name <<< "$entry"
      [[ $dir == "$parent" && $base == "$name" && -n $dir ]] || { parent=''; break; }
    done
    if [[ -n $parent ]]; then printf 'or keep them in place with --workspace-dir %s\n' "$(q "$parent")" >&2; fi
    exit 1
  fi
  migrate check || die 'the migration check failed; nothing was changed'
  printf 'Copying the old volumes into %s and %s (the old host stops meanwhile)...\n' "$station_dir" "$workspace_dir"
  listing ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station
  if ((${#listed[@]})); then
    "${docker_cli[@]}" stop --time 90 "${listed[@]}" >/dev/null 2>&1 || die 'cannot stop the old station for the migration'
  fi
  migrate copy || die 'the migration stopped with the old station stopped and its volumes unchanged; rerun the same command to continue'
  printf 'Copied the old volumes into %s and %s.\n' "$station_dir" "$workspace_dir"
fi
# station/: created here unless an earlier run or the migration made it.
if [[ ! -e $station_dir ]]; then
  mkdir -m 0700 -- "$station_dir" 2>/dev/null || die "cannot create $station_dir"
fi
hand_station
# HOME (README: 主机用户): station/home, which the override binds to /root. Compose does not create a bind source.
if [[ -L $station_dir/home ]] || ! { [[ -d $station_dir/home ]] || mkdir -m 0700 -- "$station_dir/home" 2>/dev/null; }; then
  die "$station_dir/home must be a directory"
fi

# Retire installs made by the installer before v0.3.0: the project named after
# this data directory, and any other pf-ws-* project whose container binds this
# very directory, whatever its name. Docker keeps a bind source as the path it
# had when the container was created, so a directory renamed or moved after
# the old install matches neither check; its old project is left alone
# (README.md, 旧安装). Their containers, networks and named volumes go
# (pf-home and aihub included), except a non-empty `workspace` volume, which
# may hold workspaces that never existed on the host. Host paths (--data-dir,
# --workspace-dir and old bind sources) are never removed. Transition code:
# delete it (volume_empty, retire and this check) when v0.3.0 is formally
# released.
volume_empty() {
  local entry
  entry=$("${docker_cli[@]}" run --rm --pull=never --network none --user 0:0 --entrypoint find \
    --mount "type=volume,src=$1,dst=/old,readonly,volume-nocopy" "$image_id" /old -mindepth 1 -maxdepth 1 -print -quit \
    2>/dev/null) || return 1
  [[ -z $entry ]]
}
retire() {
  local old=$1 volume role removed
  local -a containers networks volumes
  listing ps -aq --filter "label=com.docker.compose.project=$old"
  containers=("${listed[@]}")
  listing network ls -q --filter "label=com.docker.compose.project=$old"
  networks=("${listed[@]}")
  listing volume ls -q --filter "label=com.docker.compose.project=$old"
  volumes=("${listed[@]}")
  removed=$((${#containers[@]} + ${#networks[@]}))
  if ((${#containers[@]})); then
    "${docker_cli[@]}" stop --time 90 "${containers[@]}" >/dev/null 2>&1 || die "cannot stop the old installation $old"
    "${docker_cli[@]}" rm "${containers[@]}" >/dev/null 2>&1 || die "cannot remove the containers of the old installation $old"
  fi
  if ((${#networks[@]})); then
    "${docker_cli[@]}" network rm "${networks[@]}" >/dev/null 2>&1 || die "cannot remove the networks of the old installation $old"
  fi
  for volume in "${volumes[@]}"; do
    role=$("${docker_cli[@]}" volume inspect --format '{{index .Labels "com.docker.compose.volume"}}' "$volume" 2>/dev/null) ||
      die "cannot inspect the old volume $volume"
    if [[ $role == workspace ]] && ! volume_empty "$volume"; then
      printf 'Kept the old volume %s: it is not empty and may hold workspaces that were never on the host.\n' "$volume"
      printf '  Copy what you need into --workspace-dir, then remove it: docker volume rm %s\n' "$volume"
      continue
    fi
    "${docker_cli[@]}" volume rm "$volume" >/dev/null 2>&1 || die "cannot remove the old volume $volume"
    removed=$((removed + 1))
  done
  ((removed == 0)) || printf 'Removed the old installation %s; its host directories were left in place.\n' "$old"
}
olds=("pf-ws-${project_hash:0:24}")
# `docker ps --filter volume=PATH` matches a bind source or any mount
# destination. Keep only containers that bind this very directory.
listing ps -aq --filter "volume=$data_dir"
for id in "${listed[@]}"; do
  mounts=$("${docker_cli[@]}" container inspect --format \
    '{{index .Config.Labels "com.docker.compose.project"}}{{range .Mounts}}{{if eq .Type "bind"}}{{"\n"}}{{.Source}}{{end}}{{end}}' \
    "$id" 2>/dev/null) || die 'cannot inspect a container for the old installation check'
  name=${mounts%%$'\n'*}
  if [[ $name == pf-ws-* && $mounts$'\n' == *$'\n'"$data_dir"$'\n'* ]]; then olds+=("$name"); fi
done
declare -A retired=()
for old in "${olds[@]}"; do
  [[ $old == pf-ws-* && ! ${retired[$old]+yes} ]] || continue
  retired[$old]=1
  retire "$old"
done

# The images this project ran before (README: 主机镜像), taken before anything restarts: the station's and the
# front's from their containers, else host-image.json's current ones. A different station image is the one to go
# back to when the new one does not become healthy. host-image.json keeps a current and a previous image per kind;
# others of this installer's repositories, and the ones it stops keeping, go after the start (collect_garbage).
host_image=$config/host-image.json
# recorded KIND: host-image.json's current and previous image of KIND, in REPLY and REPLY2 (empty when none).
recorded() {
  local text=''
  REPLY='' REPLY2=''
  if [[ -f $host_image && ! -L $host_image ]]; then text=$(head -c 4096 -- "$host_image"); fi
  if [[ $text =~ \"$1\":\{\"current\":(null|\"(sha256:[a-f0-9]{64})\"),\"previous\":(null|\"(sha256:[a-f0-9]{64})\")\} ]]; then
    REPLY=${BASH_REMATCH[2]} REPLY2=${BASH_REMATCH[4]}
  fi
}
# container_image SERVICE: the image ID of this project's container of SERVICE, in REPLY (empty when none).
container_image() {
  local ids
  REPLY=''
  ids=$("${docker_cli[@]}" ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" 2>/dev/null) || return 0
  [[ -n $ids ]] || return 0
  REPLY=$("${docker_cli[@]}" container inspect --format '{{.Image}}' "${ids%%$'\n'*}" 2>/dev/null) || REPLY=''
  [[ $REPLY =~ ^sha256:[a-f0-9]{64}$ ]] || REPLY=''
}
# selected: the Bundle release station/components/selection.json names current (its uuid), in REPLY. stage 0 is its
# only writer (boot/CONTRACT.md I1.4); dev.22-25 launchers wrote the same format.
selected() {
  local text=''
  REPLY=''
  if [[ -f $station_dir/components/selection.json && ! -L $station_dir/components/selection.json ]]; then
    text=$(head -c 4096 -- "$station_dir/components/selection.json" 2>/dev/null) || text=''
  fi
  if [[ $text =~ \"current\":\{[^{}]*\"id\":\"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\" ]]; then
    REPLY=${BASH_REMATCH[1]}
  fi
}
container_image station
prior=$REPLY
recorded base
base_was=$REPLY base_previous=$REPLY2
[[ -n $prior ]] || prior=$base_was
rollback_image=''
if [[ -n $prior && $prior != "$image_id" ]]; then rollback_image=$prior base_previous=$prior; fi
[[ $base_previous != "$image_id" ]] || base_previous=''
container_image caddy
caddy_prior=$REPLY
recorded caddy
caddy_was=$REPLY caddy_previous=$REPLY2 caddy_current=$REPLY
[[ -n $caddy_prior ]] || caddy_prior=$caddy_was
rollback_caddy=$caddy_id
if [[ $scheme == https ]]; then
  caddy_current=$caddy_id
  if [[ -n $caddy_prior && $caddy_prior != "$caddy_id" ]]; then rollback_caddy=$caddy_prior caddy_previous=$caddy_prior; fi
  [[ $caddy_previous != "$caddy_id" ]] || caddy_previous=''
fi
# A new host (README: 同一台服务器上的多台主机, 检查之后仍失败): nothing of this project ran before this run — no
# container, no image in host-image.json, no installer configuration — or .pf-station/new-host, the marker such a run
# writes before it publishes the configuration, is still there (that run was killed or failed before it finished)
# and host-image.json is not: every installer writes that file only after an install succeeded, so a marker beside
# it is stale (a run that failed otherwise and whose host came up later, or dev.31's installer succeeding after it).
# The marker goes when an install succeeds (before host-image.json) or the new host is removed. A new host has no
# image to go back to (an image it ran never became healthy); its front not starting after the port check removes
# it again (remove_new_host).
new_host=0 new_marker=$config/new-host
if [[ -f $new_marker && ! -L $new_marker && ! -e $host_image && ! -L $host_image ]] ||
   [[ -z $prior && -z $caddy_prior && ! -e $previous_override && ! -L $previous_override ]]; then
  new_host=1 rollback_image='' base_previous='' rollback_caddy=$caddy_id caddy_previous=''
fi
# Images host-image.json held and stops holding.
dropped=("$base_was" "$caddy_was")
recorded base
dropped+=("$REPLY2")
recorded caddy
dropped+=("$REPLY2")
selected
bundle_before=$REPLY

# save_host_image BASE_CURRENT BASE_PREVIOUS CADDY_CURRENT CADDY_PREVIOUS: host-image.json.
save_host_image() {
  local -a values=()
  local value
  for value; do if [[ -n $value ]]; then values+=("\"$value\""); else values+=(null); fi; done
  printf '{"schema":1,"base":{"current":%s,"previous":%s},"caddy":{"current":%s,"previous":%s}}\n' "${values[@]}" \
    > "$config/.host-image.json.new" || die 'cannot write host-image.json'
  mv -fT -- "$config/.host-image.json.new" "$host_image" || die 'cannot write host-image.json'
}
# collect_garbage KEPT_ID...: remove the images of this installer's repositories, and the ones host-image.json stopped
# holding (`dropped`), except the KEPT_IDs, any image a container (of any project) uses, and the images another host
# on this server records in its host-image.json. A container of another station project names its Compose directory
# (the label com.docker.compose.project.working_dir), where that host keeps host-image.json; when one cannot be read,
# nothing is removed this time.
collect_garbage() {
  local id ids used other dir
  local -a removed=()
  local -A keep=() seen_id=() seen_dir=()
  for id; do [[ -z $id ]] || keep[$id]=1; done
  ids=$("${docker_cli[@]}" ps -aq 2>/dev/null) || return 0
  if [[ -n $ids ]]; then
    # shellcheck disable=SC2086 # one container ID per word
    used=$("${docker_cli[@]}" container inspect --format '{{.Image}}' $ids 2>/dev/null) || return 0
    for id in $used; do keep[$id]=1; done
    # shellcheck disable=SC2086 # one container ID per word
    used=$("${docker_cli[@]}" container inspect --format \
      $'{{index .Config.Labels "com.docker.compose.project"}}\t{{index .Config.Labels "com.docker.compose.project.working_dir"}}' \
      $ids 2>/dev/null) || return 0
    while IFS=$'\t' read -r other dir; do
      [[ $other == *pf-station-* && $other != "$project" && -n $dir && ! ${seen_dir[$dir]+yes} ]] || continue
      seen_dir[$dir]=1
      [[ -e $dir/host-image.json || -L $dir/host-image.json ]] || continue
      if [[ -L $dir/host-image.json || ! -f $dir/host-image.json || ! -r $dir/host-image.json ]]; then
        printf 'Kept every older image: cannot read the host-image.json of another host on this server (%s).\n' "$dir"
        return 0
      fi
      for id in $(head -c 4096 -- "$dir/host-image.json" | grep -oE 'sha256:[a-f0-9]{64}'); do keep[$id]=1; done
    done <<< "$used"
  fi
  ids=$("${docker_cli[@]}" image ls --no-trunc --format '{{.ID}}' "$image_repo" 2>/dev/null; \
    "${docker_cli[@]}" image ls --no-trunc --format '{{.ID}}' "$caddy_repo" 2>/dev/null) || true
  for id in $ids "${dropped[@]}"; do
    [[ $id =~ ^sha256:[a-f0-9]{64}$ && ! ${keep[$id]+yes} && ! ${seen_id[$id]+yes} ]] || continue
    seen_id[$id]=1
    if "${docker_cli[@]}" image rm --force "$id" >/dev/null 2>&1; then removed+=("${id:7:12}"); fi
  done
  ((${#removed[@]} == 0)) || printf 'Removed %s older image(s) this host no longer keeps: %s\n' "${#removed[@]}" "${removed[*]}"
}

if ((new_host)); then printf 'new host\n' > "$new_marker" || die 'cannot write the new-host marker'; fi
# Leave unchanged files in place; Compose recreates only what changed.
for file in "${files[@]}"; do
  if [[ -f $config/$file && ! -L $config/$file ]] && cmp -s -- "$stage/$file" "$config/$file"; then continue; fi
  mv -fT -- "$stage/$file" "$config/$file" || die 'cannot publish the installer configuration'
done

if [[ $scheme == http ]]; then
  # Remove a previous HTTPS front before HTTP can claim its port. Keep its CA volume.
  PF_STATION_PASSWORD=config-check-only compose "$config" --profile https rm --stop --force caddy >/dev/null 2>&1 ||
    die 'cannot remove the previous HTTPS front'
fi

# The container engine's kernel modules (README: 容器引擎, 内核模块): Kiri inside the host (privileged) needs nft_masq
# and nft_nat for its bridge networks and published ports. The host container has no /lib/modules to load them, and a
# kernel with kernel.modprobe empty does not load them on demand, so the installer, on the server, does. One loaded
# or built into the kernel is not loaded again; one this kernel ships (modules.dep) but has not loaded is loaded with
# modprobe; modules-load.d names the loaded ones that are not built in, so the next boot loads them (on systemd; other init systems may not read
# it); one it lacks, or one modprobe cannot load (a kernel that refuses it), gets a line and the
# install goes on without the engine's networking. Chinese, like the resource
# messages: the SSH install shows these lines as they are.
kiri_modules() {
  local module release modules conf=/etc/modules-load.d/polyforge-kiri.conf
  local -a loaded=() load=() missing=() failed=() done_now=()
  release=$(uname -r 2>/dev/null) || release=''
  modules=$kmod_root/lib/modules/$release
  for module in nft_masq nft_nat; do
    if grep -qs -- "^$module " "$kmod_root/proc/modules"; then loaded+=("$module")
    elif [[ -n $release ]] && grep -qsE -- "(^|/)$module\.ko$" "$modules/modules.builtin"; then :
    elif [[ -n $release ]] && grep -qsE -- "(^|/)$module\.ko(\.[a-z0-9]+)?:" "$modules/modules.dep"; then load+=("$module")
    else missing+=("$module"); fi
  done
  for module in "${load[@]}"; do
    if command -v modprobe >/dev/null && modprobe -- "$module" >/dev/null 2>&1; then done_now+=("$module"); else failed+=("$module"); fi
  done
  # modules-load.d names every loaded module of the two that is not built in. It is written when one was loaded now,
  # or when one loaded before (by hand) is not named in it yet (owner ruling 12-06).
  local -a unlisted=()
  for module in "${loaded[@]}"; do grep -qsx -- "$module" "$kmod_root$conf" || unlisted+=("$module"); done
  if ((${#done_now[@]} + ${#unlisted[@]})); then
    if { [[ -d $kmod_root/etc/modules-load.d ]] || mkdir -m 0755 -- "$kmod_root/etc/modules-load.d" 2>/dev/null; } &&
       printf "# The Polyforge host's container engine (Kiri): its bridge networks and published ports.\n%s\n" \
         "$(printf '%s\n' "${loaded[@]}" "${done_now[@]}" | sort)" > "$kmod_root$conf.new" 2>/dev/null &&
       chmod 0644 -- "$kmod_root$conf.new" && mv -fT -- "$kmod_root$conf.new" "$kmod_root$conf" 2>/dev/null; then
      if ((${#done_now[@]})); then
        printf '已加载容器引擎需要的内核模块 %s，并写入 %s（用 systemd 的服务器重启后据此自动载入）。\n' "${done_now[*]}" "$conf"
      else
        printf '容器引擎需要的内核模块 %s 已载入，但没写进 /etc/modules-load.d：已补写 %s（用 systemd 的服务器重启后据此自动载入）。\n' "${unlisted[*]}" "$conf"
      fi
    else
      rm -f -- "$kmod_root$conf.new" 2>/dev/null || true
      if ((${#done_now[@]})); then
        printf '已加载容器引擎需要的内核模块 %s，但写不了 %s：服务器重启后要再加载一次（重跑安装器即可）。\n' "${done_now[*]}" "$conf"
      else
        printf '容器引擎需要的内核模块 %s 已载入，但写不了 %s：服务器重启后要再加载一次（重跑安装器即可）。\n' "${unlisted[*]}" "$conf"
      fi
    fi
  fi
  # The installer is root: modprobe failed for another reason (kernel lockdown, a signature).
  if ((${#failed[@]})); then
    printf '内核模块 %s 没能加载（以 root 运行 modprobe 也失败了，可能是内核锁定或模块签名不符，见 dmesg）：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。\n' \
      "${failed[*]}"
  fi
  if ((${#missing[@]})); then
    printf '这台服务器的内核没有模块 %s：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。\n' "${missing[*]}"
  fi
}
kiri_modules
if ((${#proxy_names[@]})); then
  printf 'The host gets the proxy settings of this shell: %s (values not shown).\n' "${proxy_names[*]}"
fi
if ((${#proxy_dropped[@]})); then
  printf 'Dropping the proxy settings this shell does not set: %s (Compose recreates the station without them).\n' "${proxy_dropped[*]}"
fi
printf 'The host runs as root, its HOME /root (%s/home); the workspace directory belongs to %s.\n' "$station_dir" "$(label "$ws_owner")"
# The health gate (boot/CONTRACT.md I1.18.1): healthy = stage 0 `status` says live, state running and the running
# release ready. It waits up to 300 s, and up to 2000 s from the start while state is trial (a new Bundle on trial,
# AIHub migration included) or installing (a new volume's first download, 附录 B2); hold (a crash loop) or a stopped
# or restarting container fails at once; a first download that keeps failing (backoff, no selection, install.reason)
# fails as first-start-needs-network. Test-only:
# PF_INSTALL_TEST_GATE="GATE TRIAL POLL" seconds.
gate_seconds=300 trial_seconds=2000 poll_seconds=2
if [[ ${PF_INSTALL_TEST_GATE:-} =~ ^([1-9][0-9]{0,3})\ ([1-9][0-9]{0,3})\ ([1-9])$ ]]; then
  gate_seconds=${BASH_REMATCH[1]} trial_seconds=${BASH_REMATCH[2]} poll_seconds=${BASH_REMATCH[3]}
fi
unset PF_INSTALL_TEST_GATE
# gate: 0 when healthy (station, bundle_version set), else 1 with gate_reason.
station=''
gate() {
  local status state info install_reason='' deadline=$((SECONDS + gate_seconds)) cap=$((SECONDS + trial_seconds))
  gate_reason='' bundle_version=''
  while :; do
    if [[ -z $station ]]; then
      station=$(PF_STATION_PASSWORD=config-check-only compose "$config" ps -q station 2>/dev/null) || station=''
      [[ $station =~ ^[0-9a-zA-Z_.-]+$ ]] || station=''
    fi
    if [[ -n $station ]] && status=$("${docker_cli[@]}" exec --user "$target" "$station" \
         /opt/polyforge/bootstrap/bootloader status 2>/dev/null); then
      state=''
      if [[ $status =~ \"state\":\"([a-z-]{1,32})\" ]]; then state=${BASH_REMATCH[1]}; fi
      if [[ $status == *'"live":true'* && $state == running && $status =~ \"running\":\{[^{}]*\"ready\":true ]]; then
        if [[ $status =~ \"running\":\{[^{}]*\"version\":\"([0-9A-Za-z.+-]{1,128})\" ]]; then bundle_version=${BASH_REMATCH[1]}; fi
        return 0
      fi
      if [[ $state == hold ]]; then gate_reason=bundle-hold; return 1; fi
      if [[ $state == trial || $state == installing ]]; then deadline=$cap; fi
      install_reason=''
      if [[ $state == backoff && $status == *'"selection":null'* && $status =~ \"install\":\{\"reason\":\"([a-z0-9-]{1,64})\" ]]; then
        install_reason=${BASH_REMATCH[1]}
      fi
      # A proxy that refuses the download (407) or cannot be parsed does not get better on its own: the variables
      # change only with a rerun (README: 代理). Fail at once instead of after the whole gate.
      if [[ $install_reason == download-proxy-refused || $install_reason == download-proxy-invalid ]]; then
        printf "The host's first start downloads the latest Bundle through the proxy this installer passed in, and the proxy did not let it through (stage 0: %s). Fix the proxy variables (or their credentials) in this shell and run the installer again.\n" "$install_reason"
        gate_reason=first-start-needs-network
        return 1
      fi
    elif [[ -n $station ]] && info=$("${docker_cli[@]}" container inspect --format '{{.State.Status}} {{.RestartCount}}' \
           "$station" 2>/dev/null) && [[ $info =~ ^(exited|dead)\  || $info =~ \ ([3-9]|[1-9][0-9]+)$ ]]; then
      gate_reason=container-stopped
      return 1
    fi
    if ((SECONDS >= deadline)) && [[ -n $install_reason ]]; then
      printf "The host's first start downloads the latest Bundle from the distribution channel, and this server could not (stage 0: %s). Check its network and run the installer again.\n" "$install_reason"
      gate_reason=first-start-needs-network
      return 1
    fi
    if ((SECONDS >= deadline)); then gate_reason=health-timeout; return 1; fi
    sleep "$poll_seconds"
  done
}
# roll_back REASON: the new image did not become healthy. Without another image to go back to: fail as before.
# Otherwise stop the new station; when its Bundle release is no longer the one before (a dev.22-25 volume took the
# channel's Bundle through the new image's stage 0, 附录 B3), revert it offline with the new image's stage 0 (boot/CONTRACT.md I1.18.3; dev.22-25 launchers cannot,
# and read the reverted selection.json as it is); then start the previous image (and front) by ID again, passing
# Compose's health check, keep both images and exit 10.
roll_back() {
  local reason=$1 now revert_out revert_status revert_reason
  if [[ -z $rollback_image ]]; then
    if ((new_host)) && [[ $reason == front-start-failed ]]; then remove_new_host "$reason"; fi
    die "workstation startup failed ($reason) in project $project; both directories were retained. Check the project in Docker and retry."
  fi
  printf 'The host did not become healthy on the new image (%s); going back to the previous image %s...\n' "$reason" "${rollback_image:7:12}"
  listing ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station
  if ((${#listed[@]})); then
    "${docker_cli[@]}" stop --time 90 "${listed[@]}" >/dev/null 2>&1 || die "cannot stop the new station of project $project to go back"
  fi
  selected
  now=$REPLY
  if [[ -n $bundle_before && -n $now && $now != "$bundle_before" ]]; then
    printf 'Reverting the Bundle to the release before (%s) with the new image, offline...\n' "$bundle_before"
    revert_out=$(as_root --entrypoint /opt/polyforge/bootstrap/enter-station.sh -e "PF_STATION_USER=$target" \
      -v "$station_dir:/var/lib/polyforge/station" -- /opt/polyforge/bootstrap/bootloader \
      revert --expect-current "$now" --to "$bundle_before" 2>/dev/null) || true
    revert_status=failed revert_reason=''
    if [[ $revert_out =~ \"status\":\"(reverted|refused|failed)\" ]]; then revert_status=${BASH_REMATCH[1]}; fi
    if [[ $revert_out =~ \"reason\":\"([a-z0-9-]{1,64})\" ]]; then revert_reason=${BASH_REMATCH[1]}; fi
    printf 'Bundle revert: %s%s\n' "$revert_status" "${revert_reason:+ $revert_reason}"
  fi
  write_override "$rollback_caddy" previous
  mv -fT -- "$stage/install.override.yaml" "$config/install.override.yaml" || die 'cannot publish the installer configuration'
  WORKSTATION_IMAGE=$rollback_image
  if ! PF_STATION_PASSWORD="$key" compose "$config" up -d --no-build --pull never --wait --wait-timeout 180 \
      "${services[@]}" >/dev/null 2>&1; then
    die "the new host image did not start ($reason), nor did the previous image ${rollback_image:7:12} in project $project; both directories were retained"
  fi
  if [[ -n $caddy_id && $rollback_caddy != "$caddy_id" ]]; then
    caddy_current=$rollback_caddy caddy_previous=$caddy_id
  fi
  save_host_image "$rollback_image" "$image_id" "$caddy_current" "$caddy_previous"
  collect_garbage "$rollback_image" "$image_id" "$caddy_current" "$caddy_previous"
  printf 'install-workstation: the new host image %s did not start (%s); the host runs the previous image %s again. The new image stays for a retry.\n' \
    "${image_id:7:12}" "$reason" "${rollback_image:7:12}" >&2
  exit 10
}
# remove_new_host REASON: a new host whose front did not start after the port check (its port taken meanwhile, Caddy
# failing) leaves nothing running: its containers and network go with compose down — the Caddy CA volumes, the loaded
# images and both directories (station/ included) stay — then the configuration this run published and the marker
# last, so a rerun is a new install again. Any other failure leaves a new host to stage 0's own backoff, as before. An
# existing host is never removed: an upgrade or a rerun keeps it, its data and its settings.
remove_new_host() {
  printf 'The new host did not start (%s); removing its containers...\n' "$1"
  PF_STATION_PASSWORD=config-check-only compose "$config" down --remove-orphans --timeout 90 >/dev/null 2>&1 ||
    die "workstation startup failed ($1) in project $project, and removing the new host failed too; remove it with: docker compose --project-name $project --project-directory $config down"
  for file in "${files[@]}"; do rm -f -- "$config/$file"; done
  rm -f -- "$new_marker"
  local hint=''
  if [[ $1 == front-start-failed ]]; then hint=" (a port: ss -tlnp 'sport = :$port')"; fi
  die "workstation startup failed ($1) in project $project; the new host was removed (nothing of it runs) and both directories were retained. Fix the cause$hint and run the same command again."
}
printf 'Starting the host (waiting up to %s s for it to report healthy, up to %s s while a new Bundle is on trial)...\n' \
  "$gate_seconds" "$trial_seconds"
if ! PF_STATION_PASSWORD="$key" compose "$config" up -d --no-build --pull never station >/dev/null 2>&1; then
  roll_back compose-up-failed
elif ! gate; then
  roll_back "$gate_reason"
elif [[ $scheme == https ]] && ! PF_STATION_PASSWORD="$key" compose "$config" up -d --no-build --pull never --wait \
       --wait-timeout 180 "${services[@]}" >/dev/null 2>&1; then
  roll_back front-start-failed
fi
unset key
rm -f -- "$new_marker" || die 'cannot remove the new-host marker'
save_host_image "$image_id" "$base_previous" "$caddy_current" "$caddy_previous"
collect_garbage "$image_id" "$base_previous" "$caddy_current" "$caddy_previous"
if [[ -n $bundle_version ]]; then printf 'Bundle: %s\n' "$bundle_version"; fi
printf 'Workstation available at %s/app/ (Compose project %s)\n' "$origin" "$project"
printf 'Data directory: %s\nWorkspace directory: %s\n' "$data_dir" "$workspace_dir"
if [[ -n $preview_origin ]]; then printf 'Preview origin (网页 tab): %s\n' "$preview_origin"; fi
# The old volumes stay until their owner removes them.
if [[ -e $migrated ]]; then
  kept=()
  for volume in "${old_volumes[@]}"; do
    if "${docker_cli[@]}" volume inspect "$volume" >/dev/null 2>&1; then kept+=("$volume"); fi
  done
  if ((${#kept[@]})); then
    printf 'The old volumes were kept. Once the host works, remove them: docker volume rm %s\n' "${kept[*]}"
  fi
fi
# --aihub: the Bundle supervisor starts the built-in AIHub and keeps it on
# (README: 内置 AIHub). Its failure leaves the install a success: the line
# before the last one says `AIHub: failed CODE`, the supervisor's code from the
# last line of its stderr (aihub-start-failed for anything else), and the
# settings page can start it later.
if ((aihub)); then
  printf 'Starting the built-in AIHub...\n'
  aihub_code='aihub-start-failed'
  # The station container the health gate found.
  if [[ -n $station ]]; then
    if aihub_error=$("${docker_cli[@]}" exec --user "$target" "$station" /opt/polyforge/bootstrap/bootloader aihub start 2>&1 >/dev/null); then
      aihub_code=''
    elif [[ ${aihub_error##*$'\n'} =~ ^[a-z0-9-]{1,64}$ ]]; then
      aihub_code=${aihub_error##*$'\n'}
    fi
  fi
  if [[ -z $aihub_code ]]; then printf 'AIHub: running\n'; else printf 'AIHub: failed %s\n' "$aihub_code"; fi
fi
# Last line, for the SSH install's log: CPUs (with at most two decimals, only
# when docker update set a fraction) and memory in MiB (also the swap cap).
printf 'Resources: cpus=%s memory=%sm\n' "$cpus" "$memory_mib"
