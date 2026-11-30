#!/usr/bin/env bash
# Install the Linux workstation: the image of the Mac seed (linux/amd64) under
# Docker Compose, with compose.linux.yaml and Caddyfile.linux from this directory.
set +x +v
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  printf '%s\n' 'Usage: install-workstation.sh --scheme http|https --host HOST --port PORT --data-dir /PATH' \
    '       [--mount /SOURCE:/workspace/NAME:ro|rw]... (--key KEY | --key-stdin)' \
    '       [--bind IPV4 (HTTPS only)] [--version vX.Y.Z | --image REPO:TAG|REPO@sha256:DIGEST] [--offline]' \
    'HTTP serves localhost or 127.0.0.1 only. Defaults to ghcr.io/silgrid/polyforge-workstation:v0.3.0.' \
    '--offline uses local images only.'
}

die() { printf 'install-workstation: %s\n' "$1" >&2; exit 1; }

unset key PF_STATION_PASSWORD PF_STATION_ORIGIN WORKSTATION_IMAGE WORKSTATION_HTTPS_HOST DOCKER_CONTEXT
for var in ${!COMPOSE_@}; do unset "$var"; done

key='' scheme='' host='' port='' data_dir='' version='' image='' offline=0 bind_override=''
mount_specs=()
declare -A seen=()
while (($#)); do
  case $1 in
    -h|--help) usage; exit 0 ;;
    --offline|--key-stdin) ;;
    --scheme|--host|--port|--data-dir|--key|--mount|--version|--image|--bind)
      if (($# < 2)) || [[ $2 == --* ]]; then die "missing value for $1"; fi
      ;;
    *) die 'unknown argument (see --help)' ;;
  esac
  [[ $1 == --mount || ! ${seen[$1]+yes} ]] || die "repeated option: $1"
  seen[$1]=1
  case $1 in
    --offline) offline=1; shift; continue ;;
    --key-stdin) shift; continue ;;
    --scheme) scheme=$2 ;;
    --host) host=$2 ;;
    --port) port=$2 ;;
    --bind) bind_override=$2 ;;
    --data-dir) data_dir=$2 ;;
    --key) key=$2 ;;
    --mount) mount_specs+=("$2") ;;
    --version) version=$2 ;;
    --image) image=$2 ;;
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
# The station accepts an HTTP origin only on a loopback name it knows
# (service/config.ts). Anything reachable beyond this host goes through HTTPS.
if [[ $scheme == http ]]; then
  [[ $host == localhost || $host == 127.0.0.1 ]] || die 'HTTP serves only localhost or 127.0.0.1; use --scheme https for other hosts'
  [[ ! ${seen[--bind]+yes} ]] || die '--bind applies to --scheme https only'
  bind_ip=127.0.0.1
  origin=http://$host:$port
else
  bind_ip=0.0.0.0
  if [[ $host == localhost || $host == *.localhost ]]; then bind_ip=127.0.0.1; fi
  if [[ $host == 127.* && $host =~ ^[0-9.]+$ ]]; then bind_ip=$host; fi
  if [[ ${seen[--bind]+yes} ]]; then
    valid_ipv4 "$bind_override" || die '--bind must be an IPv4 literal'
    bind_ip=$bind_override
  fi
  origin=https://$host
  ((port == 443)) || origin+=":$port"
fi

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

[[ $(uname -sm) == 'Linux x86_64' ]] || die 'the installer supports Linux amd64'
for tool in cmp docker flock mktemp realpath sha256sum stat; do
  command -v "$tool" >/dev/null || die "required command not found: $tool"
done

valid_path() {
  [[ $1 == /* && $1 != / && $1 != *[[:cntrl:]:]* && $1 != *//* && $1/ != */./* && $1/ != */../* ]]
}
overlap() { [[ $1 == "$2" || $1 == "$2/"* || $2 == "$1/"* ]]; }
protected=(/run /proc /sys /dev)

valid_path "$data_dir" || die '--data-dir must be a non-root absolute directory path'
IFS= read -r -d '' data_dir < <(realpath -zm -- "$data_dir" 2>/dev/null) || die 'cannot resolve --data-dir'
valid_path "$data_dir" || die 'invalid canonical data directory'
for system_dir in "${protected[@]}"; do
  ! overlap "$data_dir" "$system_dir" || die '--data-dir overlaps a protected host directory'
done
# Each --mount adds one workspace directory under the container's /workspace.
# The container runs as node (uid 1000), which must own a writable source.
sources=() targets=() modes=()
for spec in "${mount_specs[@]}"; do
  [[ $spec =~ ^([^:]+):([^:]+):(ro|rw)$ ]] || die '--mount must be /SOURCE:/workspace/NAME:ro|rw'
  source=${BASH_REMATCH[1]} target=${BASH_REMATCH[2]%/} mode=${BASH_REMATCH[3]}
  [[ $target =~ ^/workspace/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] ||
    die '--mount target must be /workspace/NAME (NAME: letters, digits, ".", "_", "-")'
  for path in "${targets[@]}"; do [[ $path != "$target" ]] || die '--mount targets must be distinct'; done
  valid_path "$source" || die '--mount source must be a non-root absolute directory path'
  [[ -d $source ]] || die '--mount source must be an existing directory'
  IFS= read -r -d '' source < <(realpath -ze -- "$source" 2>/dev/null) || die 'cannot resolve --mount source'
  valid_path "$source" || die 'invalid canonical --mount source'
  ! overlap "$source" "$data_dir" || die '--mount source overlaps the data directory'
  for system_dir in "${protected[@]}"; do
    ! overlap "$source" "$system_dir" || die '--mount source overlaps a protected host directory'
  done
  if [[ $mode == rw && $(stat -c %u -- "$source") != 1000 ]]; then
    die '--mount rw source must be owned by uid 1000 (the container user node)'
  fi
  for i in "${!sources[@]}"; do
    if overlap "$source" "${sources[i]}" && [[ $mode == rw || ${modes[i]} == rw ]]; then
      die 'overlapping --mount sources must both be read-only'
    fi
  done
  sources+=("$source") targets+=("$target") modes+=("$mode")
done

# Bind sources refer to the local daemon's host paths. Fix the endpoint and
# do not let a context, .env or Compose setting change the project or profiles.
docker_cli=(docker --host unix:///var/run/docker.sock)
engine=$("${docker_cli[@]}" info --format '{{.OSType}}/{{.Architecture}}' 2>/dev/null) || die 'cannot reach the local Docker engine'
[[ $engine == linux/x86_64 || $engine == linux/amd64 ]] || die 'the Docker engine must be Linux amd64'
"${docker_cli[@]}" compose version >/dev/null 2>&1 || die 'Docker Compose v2 is required'

mkdir -p -- "$data_dir" 2>/dev/null || die 'cannot create the data directory'
[[ -O $data_dir && $(stat -c '%a' -- "$data_dir") == 700 ]] || die 'the data directory must be owned by the installer user with mode 0700'
{ exec 9<"$data_dir"; } 2>/dev/null || die 'cannot open the data directory for locking'
flock -n 9 2>/dev/null || die 'another install holds the data directory lock'

inspect_image() {
  "${docker_cli[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image" 2>/dev/null
}
if ! image_info=$(inspect_image); then
  ((offline == 0)) || die 'workstation image is missing locally (--offline)'
  "${docker_cli[@]}" image pull --platform linux/amd64 "$image" >/dev/null 2>&1 || die 'workstation image pull failed'
  image_info=$(inspect_image) || die 'cannot inspect the pulled workstation image'
fi
[[ $image_info =~ ^(sha256:[a-f0-9]{64})\ linux/amd64$ ]] || die 'workstation image must be Linux amd64'
image_id=${BASH_REMATCH[1]}

# The project name derives from the data directory, so a rerun reuses the
# project and its named volumes. Installers before v0.3.0 used pf-ws-<same hash>.
project_hash=$(printf '%s' "$data_dir" | sha256sum)
project=pf-station-${project_hash:0:24}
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
  if [[ $scheme == http ]]; then printf '    ports:\n      - "%s:%s:30141"\n' "$bind_ip" "$port"; fi
  if ((${#sources[@]})); then
    printf '%s\n' '    volumes:'
    for i in "${!sources[@]}"; do
      read_only=false
      [[ ${modes[i]} == rw ]] || read_only=true
      printf '      - type: bind\n        source: %s\n        target: %s\n        read_only: %s\n        bind:\n          create_host_path: false\n' \
        "$(yaml_path "${sources[i]}")" "$(yaml_path "${targets[i]}")" "$read_only"
    done
  fi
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
  PF_STATION_PASSWORD=config-check-only compose "$stage" pull --policy missing caddy >/dev/null 2>&1 ||
    die 'HTTPS front image pull failed'
fi

# Retire installs made by the installer before v0.3.0: the project named after
# this data directory, and any other pf-ws-* project whose container binds this
# very directory, whatever its name. Docker keeps a bind source as the path it
# had when the container was created, so a directory renamed or moved after
# the old install matches neither check; its old project is left alone
# (README.md, 旧安装). Their containers, networks and named volumes go
# (pf-home and aihub included), except a non-empty `workspace` volume, which
# may hold workspaces that never existed on the host. Host paths (--data-dir,
# --mount sources) are never removed.

# listing ARGS...: one Docker listing into the array `listed`, or stop.
listing() {
  local out
  out=$("${docker_cli[@]}" "$@" 2>/dev/null) || die 'cannot list Docker resources for the old installation check'
  listed=()
  [[ -z $out ]] || readarray -t listed <<< "$out"
}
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
      printf '  Copy what you need into a --mount source, then remove it: docker volume rm %s\n' "$volume"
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

if ! PF_STATION_PASSWORD="$key" compose "$config" up -d --no-build --pull never --wait --wait-timeout 180 \
    "${services[@]}" >/dev/null 2>&1; then
  die "workstation startup failed (or timed out) in project $project; volumes were retained. Check the project in Docker and retry."
fi
unset key
printf 'Workstation available at %s/app/ (Compose project %s)\n' "$origin" "$project"
