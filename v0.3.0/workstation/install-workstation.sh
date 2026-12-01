#!/usr/bin/env bash
# Install a Polyforge host on Linux: the image of the Mac seed (linux/amd64)
# under Docker Compose, with compose.linux.yaml and Caddyfile.linux from this
# directory. The host keeps everything in two host directories: --data-dir
# (the installer's configuration in .pf-station/, the host's data in station/,
# the container's /var/lib/polyforge/station) and --workspace-dir (the
# container's /workspace).
set +x +v
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  printf '%s\n' 'Usage: install-workstation.sh --scheme http|https --host HOST --port PORT' \
    '       --data-dir /PATH --workspace-dir /PATH (--key KEY | --key-stdin)' \
    '       [--bind IPV4] [--version vX.Y.Z | --image REPO:TAG|REPO@sha256:DIGEST] [--offline]' \
    '       [--cpus N] [--memory MIB | Nm | Ng]' \
    'HTTP sends the key in clear text: use it on a trusted network or VPN only.' \
    'Defaults to ghcr.io/silgrid/polyforge-workstation:v0.3.0. --offline uses local images only.' \
    'Without --cpus or --memory the host keeps its container'"'"'s current limit, else gets 70 % of the server.'
}

die() { printf 'install-workstation: %s\n' "$1" >&2; exit 1; }

unset key PF_STATION_PASSWORD PF_STATION_ORIGIN WORKSTATION_IMAGE WORKSTATION_HTTPS_HOST DOCKER_CONTEXT
for var in ${!COMPOSE_@}; do unset "$var"; done

key='' scheme='' host='' port='' data_dir='' workspace_dir='' version='' image='' offline=0 bind_override=''
cpus_arg='' memory_arg=''
declare -A seen=()
while (($#)); do
  case $1 in
    -h|--help) usage; exit 0 ;;
    --mount) die '--mount was removed: put each directory under --workspace-dir (README: 迁移)' ;;
    --offline|--key-stdin) ;;
    --scheme|--host|--port|--data-dir|--workspace-dir|--key|--version|--image|--bind|--cpus|--memory)
      if (($# < 2)) || [[ $2 == --* ]]; then die "missing value for $1"; fi
      ;;
    *) die 'unknown argument (see --help)' ;;
  esac
  [[ ! ${seen[$1]+yes} ]] || die "repeated option: $1"
  seen[$1]=1
  case $1 in
    --offline) offline=1; shift; continue ;;
    --key-stdin) shift; continue ;;
    --scheme) scheme=$2 ;;
    --host) host=$2 ;;
    --port) port=$2 ;;
    --bind) bind_override=$2 ;;
    --data-dir) data_dir=$2 ;;
    --workspace-dir) workspace_dir=$2 ;;
    --key) key=$2 ;;
    --version) version=$2 ;;
    --image) image=$2 ;;
    --cpus) cpus_arg=$2 ;;
    --memory) memory_arg=$2 ;;
  esac
  shift 2
done

[[ $scheme == http || $scheme == https ]] || die '--scheme must be http or https'
host=${host,,}
host=${host%.}
[[ ${#host} -le 253 && $host =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$ ]] ||
  die '--host must be a DNS hostname or IPv4 literal, without a scheme or port'
valid_ipv4() {
  local part
  local -a octets
  [[ $1 =~ ^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$ ]] || return 1
  IFS=. read -r -a octets <<< "$1"
  for part in "${octets[@]}"; do ((part <= 255)) || return 1; done
}
if [[ $host =~ ^[0-9.]+$ ]]; then valid_ipv4 "$host" || die 'invalid IPv4 address'; fi
if [[ ! $port =~ ^[0-9]{1,5}$ ]] || ((10#$port < 1 || 10#$port > 65535)); then
  die '--port must be between 1 and 65535'
fi
port=$((10#$port))
# HTTP publishes the station itself, HTTPS publishes the Caddy front. A
# loopback host stays on loopback; any other host listens on every interface.
# HTTP sends the key and the session cookie in clear text (README).
bind_ip=0.0.0.0
if [[ $host == localhost || $host == *.localhost ]]; then bind_ip=127.0.0.1; fi
if [[ $host == 127.* && $host =~ ^[0-9.]+$ ]]; then bind_ip=$host; fi
if [[ ${seen[--bind]+yes} ]]; then
  valid_ipv4 "$bind_override" || die '--bind must be an IPv4 literal'
  bind_ip=$bind_override
fi
# The origin omits the scheme's default port, as a browser's Origin header does.
default_port=443
[[ $scheme == https ]] || default_port=80
origin=$scheme://$host
((port == default_port)) || origin+=":$port"

if [[ ${seen[--key-stdin]+yes} ]]; then
  [[ ! ${seen[--key]+yes} ]] || die 'choose either --key or --key-stdin'
  IFS= read -r key || [[ -n $key ]] || die 'no key on stdin'
fi
[[ $key =~ [^[:space:]] && $key != *[[:cntrl:]]* ]] || die 'a nonblank key without control characters is required'

if [[ ${seen[--image]+yes} ]]; then
  [[ ! ${seen[--version]+yes} ]] || die 'choose either --version or --image'
else
  [[ ${seen[--version]+yes} ]] || version=v0.3.0
  [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(dev|gmi)\.[0-9]+)?$ ]] || die 'invalid --version'
  image=ghcr.io/silgrid/polyforge-workstation:$version
fi
[[ $image =~ ^[a-z0-9][a-z0-9._:/-]*(:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$ && ${image##*:} != latest ]] ||
  die '--image requires an explicit non-latest tag or a sha256 digest'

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

[[ $(uname -sm) == 'Linux x86_64' ]] || die 'the installer supports Linux amd64'
for tool in cmp docker find flock mktemp realpath sha256sum stat; do
  command -v "$tool" >/dev/null || die "required command not found: $tool"
done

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
canonical --data-dir "$data_dir"
data_dir=$REPLY
canonical --workspace-dir "$workspace_dir"
workspace_dir=$REPLY
! overlap "$data_dir" "$workspace_dir" || die '--data-dir and --workspace-dir must be two directories, neither inside the other'
station_dir=$data_dir/station
# q PATH: PATH quoted for a command line the user can paste.
q() { printf '%q' "$1"; }
# The container runs as node (uid 1000), which owns both bind sources.
empty_dir() { [[ -z $(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>&1) ]]; }
if [[ -e $workspace_dir || -L $workspace_dir ]]; then
  [[ -d $workspace_dir ]] || die '--workspace-dir must be a directory'
  if [[ $(stat -c %u -- "$workspace_dir") != 1000 ]] && ! empty_dir "$workspace_dir"; then
    die "the workspace directory must belong to uid 1000 (the container user node): sudo chown 1000:1000 $(q "$workspace_dir")"
  fi
fi

# Bind sources refer to the local daemon's host paths. Fix the endpoint and
# do not let a context, .env or Compose setting change the project or profiles.
docker_cli=(docker --host unix:///var/run/docker.sock)
engine=$("${docker_cli[@]}" info --format '{{.OSType}}/{{.Architecture}} {{.NCPU}} {{.MemTotal}}' 2>/dev/null) ||
  die 'cannot reach the local Docker engine'
read -r engine total_cpus total_memory <<< "$engine"
[[ $engine == linux/x86_64 || $engine == linux/amd64 ]] || die 'the Docker engine must be Linux amd64'
# The engine's CPUs bound docker's --cpus; its MemTotal is /proc/meminfo's, in bytes.
[[ $total_cpus =~ ^[1-9][0-9]{0,5}$ && $total_memory =~ ^[1-9][0-9]{0,18}$ ]] || die '无法从 Docker 读取服务器的 CPU 核数和内存总量。'
total_memory_mib=$((total_memory / 1048576))
if [[ -n $cpus ]] && ((cpus > total_cpus)); then die "CPU 上限须为 1 到 $total_cpus 之间的整数。"; fi
if [[ -n $memory_mib ]]; then
  ((total_memory_mib >= min_memory_mib)) || die "内存只有 $total_memory_mib MiB，不够设置上限（至少 $min_memory_mib MiB）。"
  ((memory_mib <= total_memory_mib)) || die "内存上限须为 $min_memory_mib 到 $total_memory_mib 之间的整数（MiB）。"
fi
"${docker_cli[@]}" compose version >/dev/null 2>&1 || die 'Docker Compose v2 is required'

mkdir -p -- "$data_dir" 2>/dev/null || die 'cannot create the data directory'
[[ -O $data_dir && $(stat -c '%a' -- "$data_dir") == 700 ]] || die 'the data directory must be owned by the installer user with mode 0700'
{ exec 9<"$data_dir"; } 2>/dev/null || die 'cannot open the data directory for locking'
flock -n 9 2>/dev/null || die 'another install holds the data directory lock'
# station/ belongs to node with mode 0700. An empty one still owned by this
# user is the leftover of a run that stopped before handing it over.
if [[ -e $station_dir || -L $station_dir ]]; then
  [[ -d $station_dir && ! -L $station_dir ]] || die "$station_dir must be a directory, not a symbolic link"
  if [[ $(stat -c '%u %a' -- "$station_dir") != '1000 700' ]] && ! { [[ -O $station_dir ]] && empty_dir "$station_dir"; }; then
    die "$station_dir must belong to uid 1000 with mode 0700: sudo chown 1000:1000 $(q "$station_dir") && sudo chmod 0700 $(q "$station_dir")"
  fi
fi

inspect_image() {
  "${docker_cli[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image" 2>/dev/null
}
if ! image_info=$(inspect_image); then
  ((offline == 0)) || die 'workstation image is missing locally (--offline)'
  printf 'Pulling image %s...\n' "$image"
  "${docker_cli[@]}" image pull --platform linux/amd64 "$image" >/dev/null 2>&1 || die 'workstation image pull failed'
  image_info=$(inspect_image) || die 'cannot inspect the pulled workstation image'
fi
[[ $image_info =~ ^(sha256:[a-f0-9]{64})\ linux/amd64$ ]] || die 'workstation image must be Linux amd64'
image_id=${BASH_REMATCH[1]}

# The project name derives from the data directory, so a rerun reuses the
# project. Installers before v0.3.0 used pf-ws-<same hash>.
project_hash=$(printf '%s' "$data_dir" | sha256sum)
project=pf-station-${project_hash:0:24}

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

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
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
{
  printf '%s\n' 'services:' '  station:' '    platform: linux/amd64'
  # Swap is capped with memory: no swap beyond the limit, so a host past it
  # loses a process (README: 资源上限) instead of slowing down.
  printf '    cpus: %s\n    mem_limit: %sm\n    memswap_limit: %sm\n' "$cpus" "$memory_mib" "$memory_mib"
  printf '%s\n' '    environment:'
  printf '      PF_STATION_WORKSPACE_HOST: %s\n' "$(yaml_path "$workspace_dir")"
  if [[ $scheme == http ]]; then printf '    ports:\n      - "%s:%s:30141"\n' "$bind_ip" "$port"; fi
  printf '%s\n' '    volumes:'
  for bind in "$station_dir:/var/lib/polyforge/station" "$workspace_dir:/workspace"; do
    printf '      - type: bind\n        source: %s\n        target: %s\n        bind:\n          create_host_path: false\n' \
      "$(yaml_path "${bind%:*}")" "${bind##*:}"
  done
  if [[ $scheme == https ]]; then
    # A changed Caddyfile changes this label, so Compose replaces the front.
    printf '%s\n' '  caddy:' '    platform: linux/amd64' '    labels:'
    printf '      io.polyforge.station.caddyfile-sha256: "%s"\n' "${caddy_sum%% *}"
    printf '    ports:\n      - "%s:%s:443"\n' "$bind_ip" "$port"
  fi
} > "$stage/install.override.yaml"
files+=(install.override.yaml)

export WORKSTATION_IMAGE="$image_id" PF_STATION_ORIGIN="$origin" WORKSTATION_HTTPS_HOST="$host"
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
if [[ $scheme == https ]] && ((offline == 0)); then
  printf 'Pulling the HTTPS front (Caddy) if missing...\n'
  PF_STATION_PASSWORD=config-check-only compose "$stage" pull --policy missing caddy >/dev/null 2>&1 ||
    die 'HTTPS front image pull failed'
fi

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
# own DIR MODE: hand DIR (not its content) to node with MODE.
own() {
  chmod "$2" -- "$1" 2>/dev/null || true
  [[ $(stat -c '%u:%g %a' -- "$1") != "1000:1000 ${2#0}" ]] || return 0
  # shellcheck disable=SC2016 # Expanded by the helper's shell.
  as_root --entrypoint sh -v "$1:/target" -- -c 'chown 1000:1000 "$1" && chmod "$2" "$1"' own /target "$2" >/dev/null 2>&1 ||
    die "cannot hand $1 to uid 1000"
}
# The workspace directory: created, or empty and not node's yet (checked above).
if [[ ! -e $workspace_dir ]]; then
  mkdir -p -- "$workspace_dir" 2>/dev/null || die 'cannot create the workspace directory'
  own "$workspace_dir" 0750
elif [[ $(stat -c %u -- "$workspace_dir") != 1000 ]]; then
  own "$workspace_dir" 0750
fi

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
# station.migrating, verified, renamed to station; workspace volume entries to
# .polyforge-migrating/copy, verified, renamed to .polyforge-migrating/ready,
# then each into the workspace directory; then the migrated.json marker). Each
# step is redone or skipped by what exists, so a rerun continues after any
# interruption. Sockets are not copied. Exit 3: refused with a message.
read -r -d '' migrate_program <<'MIGRATE' || true
set -euo pipefail
shopt -s nullglob dotglob
umask 077
export LC_ALL=C
phase=$1 old_state=$2 old_workspace=$3 data=$4 workspace=$5 owner=$6 marker=$7 record=$8
shift 8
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
  chown 1000:1000 -- "$data/station.migrating"
  chmod 0700 -- "$data/station.migrating"
  sync -f -- "$data/station.migrating"
  mv -T -- "$data/station.migrating" "$data/station"
  sync -f -- "$data"
fi
if [[ ! -d $stage/ready ]] && ((${#picked[@]})); then
  rm -rf -- "$stage"
  mkdir -m 0700 -- "$stage" "$stage/copy"
  for name in "${picked[@]}"; do copy_verified "$old_workspace/$name" "$stage/copy/$name"; done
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
    "$state_arg" "$workspace_arg" /data /workspace "$(id -u):$(id -g)" /data/.pf-station/migrated.json "$record" "${mount_names[@]}"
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
    while IFS=$'\t' read -r target source; do
      [[ $target =~ ^/workspace/([^/]+)$ ]] || continue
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
# station/: created here unless migrated, or the empty leftover checked above.
if [[ ! -e $station_dir ]]; then
  mkdir -m 0700 -- "$station_dir" 2>/dev/null || die "cannot create $station_dir"
  own "$station_dir" 0700
elif [[ -O $station_dir && $(stat -c '%u %a' -- "$station_dir") != '1000 700' ]]; then
  own "$station_dir" 0700
fi

# Retire installs made by the installer before v0.3.0: the project named after
# this data directory, and any other pf-ws-* project whose container binds this
# very directory, whatever its name. Docker keeps a bind source as the path it
# had when the container was created, so a directory renamed or moved after
# the old install matches neither check; its old project is left alone
# (README.md, 旧安装). Their containers, networks and named volumes go
# (pf-home and aihub included), except a non-empty `workspace` volume, which
# may hold workspaces that never existed on the host. Host paths (--data-dir,
# --workspace-dir and old bind sources) are never removed.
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

printf 'Starting the host (waiting up to 180 s for its health check)...\n'
if ! PF_STATION_PASSWORD="$key" compose "$config" up -d --no-build --pull never --wait --wait-timeout 180 \
    "${services[@]}" >/dev/null 2>&1; then
  die "workstation startup failed (or timed out) in project $project; both directories were retained. Check the project in Docker and retry."
fi
unset key
printf 'Workstation available at %s/app/ (Compose project %s)\n' "$origin" "$project"
printf 'Data directory: %s\nWorkspace directory: %s\n' "$data_dir" "$workspace_dir"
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
# Last line, for the SSH install's log: CPUs (with at most two decimals, only
# when docker update set a fraction) and memory in MiB (also the swap cap).
printf 'Resources: cpus=%s memory=%sm\n' "$cpus" "$memory_mib"
