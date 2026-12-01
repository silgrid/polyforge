#!/usr/bin/env bash
# Opt-in smoke for the local Docker engine: install a cached linux/amd64 host
# image with install-workstation.sh, then check login, HOME, the two host
# directories (owners, content in both directions, PF_STATION_WORKSPACE_HOST),
# the Unix sockets on the bound data directory, the Bundle check, a repeat install,
# the resource limits (70 % default, kept after docker update, given values) and
# the recreation of the container with its data kept.
#   --https        HTTPS front on workstation.localhost
#   --http-remote  HTTP on a host name that is not loopback (published on
#                  127.0.0.1 with --bind); needs a station that accepts HTTP
#                  on any address
# SMOKE_PORT sets the host port (default: a free one; 80 checks an HTTP origin without a port).
set -euo pipefail
umask 077
scheme=http mode=loopback
case ${1:-} in
  --https) scheme=https mode=https; shift ;;
  --http-remote) mode=remote; shift ;;
esac
[[ $# == 1 ]] || { printf 'Usage: %s [--https | --http-remote] REPO:TAG|REPO@sha256:DIGEST\n' "$0" >&2; exit 1; }
image_ref=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
unset DOCKER_CONTEXT
engine=(docker --host unix:///var/run/docker.sock)
fail() { printf 'Smoke: %s\n' "$1" >&2; exit 1; }
identity=$("${engine[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image_ref") ||
  fail "cannot inspect $image_ref locally (offline smoke)"
read -r expected_image platform <<< "$identity"
[[ $expected_image =~ ^sha256:[a-f0-9]{64}$ && $platform == linux/amd64 ]] || fail 'host image must be Linux amd64'
printf 'Host image (offline) ref=%s id=%s\n' "$image_ref" "$expected_image"
tmp=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
work=$(mktemp -d -- "$tmp/pf-station-smoke.XXXXXXXX")
# Both host directories carry spaces, quotes and Compose interpolation syntax.
data="$work/install data"
ws="$work/work 'space' \$HOME"
hash=$(printf '%s' "$data" | sha256sum)
project=pf-station-${hash:0:24}
cleanup() {
  local failed=0 item
  while IFS= read -r item; do
    [[ -z $item ]] || "${engine[@]}" rm -fv "$item" >/dev/null || failed=1
  done < <("${engine[@]}" ps -aq --filter "label=com.docker.compose.project=$project")
  while IFS= read -r item; do
    [[ -z $item ]] || "${engine[@]}" network rm "$item" >/dev/null || failed=1
  done < <("${engine[@]}" network ls -q --filter "label=com.docker.compose.project=$project")
  while IFS= read -r item; do
    [[ -z $item ]] || "${engine[@]}" volume rm "$item" >/dev/null || failed=1
  done < <("${engine[@]}" volume ls -q --filter "label=com.docker.compose.project=$project")
  # Both directories belong to uid 1000: a user other than root or 1000 removes them as root in the image.
  if ! rm -rf -- "$work" 2>/dev/null; then
    "${engine[@]}" run --rm --pull=never --network none --user 0:0 --entrypoint rm -v "$work:/smoke" "$expected_image" \
      -rf /smoke/install\ data "/smoke/work 'space' \$HOME" >/dev/null || failed=1
    rm -rf -- "$work" || failed=1
  fi
  return "$failed"
}
finish() {
  local status=$?
  if ! cleanup; then
    printf 'Smoke cleanup failed for %s\n' "$project" >&2
    exit 1
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
port=${SMOKE_PORT:-$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}
# shellcheck disable=SC2016 # Verify a literal Compose-like reference survives Docker transport.
key='workstation-local-smoke-${LITERAL}:$ fixture'
ws_host=127.0.0.1 extra=()
case $mode in
  https) ws_host=workstation.localhost ;;
  remote) ws_host=station.example.test extra=(--bind 127.0.0.1) ;;
esac
origin=$scheme://$ws_host
if [[ $scheme == http && $port != 80 || $scheme == https && $port != 443 ]]; then origin+=":$port"; fi
install() {
  printf '%s\n' "$key" | "$here/install-workstation.sh" --scheme "$scheme" --host "$ws_host" --port "$port" \
    --data-dir "$data" --workspace-dir "$ws" "${extra[@]}" --offline --image "$image_ref" "$@" --key-stdin
}
container() {
  "${engine[@]}" ps -q --no-trunc --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1"
}
check_image() {
  local phase=$1 id=$2 actual
  [[ -n $id ]] || fail "$phase: station is not running"
  actual=$("${engine[@]}" container inspect --format '{{.Image}}' "$id")
  [[ $actual == "$expected_image" ]] || fail "$phase: station image is $actual, expected $expected_image"
  printf '%s station container=%s image_id=%s\n' "$phase" "$id" "$actual"
}
# The default limits from this machine's nproc and /proc/meminfo (the installer
# asks Docker): 70 %, rounded down, memory in whole MiB first, at least 1 CPU and 2048 MiB.
default_cpus=$(($(nproc) * 7 / 10))
((default_cpus >= 1)) || default_cpus=1
total_mib=$(($(awk '$1 == "MemTotal:" { print $2 }' /proc/meminfo) / 1024))
default_mib=$((total_mib * 7 / 10))
((default_mib >= 2048)) || default_mib=2048
# check_limits PHASE OUTPUT CPUS MIB: the install's last line and the station's HostConfig.
check_limits() {
  local phase=$1 output=$2 cpus=$3 mib=$4 actual nano memory swap
  [[ $(tail -n1 "$output") == "Resources: cpus=$cpus memory=${mib}m" ]] ||
    fail "$phase: last install line is '$(tail -n1 "$output")', expected the limits cpus=$cpus memory=${mib}m"
  actual=$("${engine[@]}" container inspect --format '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' \
    "$(container station)")
  read -r nano memory swap <<< "$actual"
  # Compose computes NanoCpus in float32 (`cpus: 22` gives 22000001024): compare hundredths of a CPU.
  [[ $(((nano + 5000000) / 10000000)) == $((cpus * 100)) && $memory == $((mib << 20)) && $swap == "$memory" ]] ||
    fail "$phase: station NanoCpus Memory MemorySwap are $actual, expected $cpus CPUs and $mib MiB"
  printf 'PASS: %s limits NanoCpus Memory MemorySwap = %s\n' "$phase" "$actual"
}
request=(curl -q --noproxy '*' --max-time 5 -sS)
if [[ $mode != loopback ]]; then request+=(--resolve "$ws_host:$port:127.0.0.1"); fi
if [[ $scheme == https ]]; then request+=(--cacert "$work/ca.crt"); fi
status() { "${request[@]}" -o "$work/body" -D "$work/headers" -w '%{http_code}' "$@"; }
verify_web() {
  local phase=$1 attempt
  python3 -c 'import json, sys; print(json.dumps({"password": sys.argv[1]}))' "$key" > "$work/password.json"
  if [[ $scheme == https ]]; then
    for ((attempt = 0; attempt < 15; attempt++)); do
      "${engine[@]}" exec "$(container caddy)" cat /data/caddy/pki/authorities/local/root.crt > "$work/ca.crt" 2>/dev/null &&
        [[ -s $work/ca.crt ]] && [[ $(status "$origin/app/" 2>/dev/null) == 200 ]] && break
      sleep 1
    done
    ((attempt < 15)) || fail "$phase: HTTPS front did not serve /app/ with its internal CA"
    local trust=0
    curl -q --noproxy '*' --max-time 5 -sS --resolve "$ws_host:$port:127.0.0.1" -o /dev/null "$origin/app/" 2>/dev/null || trust=$?
    [[ $trust == 60 ]] || fail "$phase: expected curl trust error 60 without the Caddy CA, got $trust"
    [[ $("${engine[@]}" port "$(container caddy)") == "443/tcp -> 127.0.0.1:$port" ]] || fail "$phase: Caddy port bindings"
    [[ -z $("${engine[@]}" port "$(container station)") ]] || fail "$phase: the station publishes a port behind HTTPS"
  else
    [[ $(status "$origin/app/") == 200 ]] || fail "$phase: /app/ is not served"
    [[ $("${engine[@]}" port "$(container station)") == "30141/tcp -> 127.0.0.1:$port" ]] || fail "$phase: station port bindings"
  fi
  [[ $(status "$origin/api/web-auth") == 200 ]] || fail "$phase: anonymous web-auth"
  grep -q '"authenticated":false' "$work/body" || fail "$phase: anonymous web-auth body"
  local -a login=(-H 'Content-Type: application/json' --data-binary "@$work/password.json")
  [[ $(status "$origin/api/web-auth" "${login[@]}" -H 'Origin: https://other.example.test') == 403 ]] || fail "$phase: cross-origin login"
  [[ $(status "$origin/api/web-auth" "${login[@]}" -H "Origin: $origin" -c "$work/cookies") == 200 ]] || fail "$phase: login"
  if [[ $scheme == https ]]; then
    grep -Eiq '^set-cookie:.*; secure' "$work/headers" || fail "$phase: HTTPS login did not set a Secure cookie"
  fi
  [[ $(status "$origin/api/web-auth" -b "$work/cookies") == 200 ]] || fail "$phase: session cookie"
  grep -q '"authenticated":true' "$work/body" || fail "$phase: session cookie body"
  printf 'PASS: %s %s /app/, login, cross-origin refusal and session at %s\n' "$phase" "$scheme" "$origin"
}
# verify_container PHASE ID: HOME, both binds and the sockets on the data directory.
verify_container() {
  # shellcheck disable=SC2016 # Expanded by the container shell.
  "${engine[@]}" exec "$2" bash -ec '
    test "$HOME" = /var/lib/polyforge/station/home
    test "$(getent passwd node | cut -d: -f6)" = "$HOME"
    test "$(stat -c %a "$HOME")" = 700
    test "$PF_STATION_WORKSPACE_HOST" = "$1"
    s=/var/lib/polyforge/station
    for i in $(seq 50); do test -S "$s/components/control.sock" && break; sleep 0.2; done
    test -S "$s/components/control.sock"
    test -S "$s/polyforge-data/daemon.sock"
    grep -q " /var/lib/polyforge/station " /proc/self/mountinfo
    grep -q " /workspace " /proc/self/mountinfo
  ' smoke "$ws" || fail "$1: HOME, binds, PF_STATION_WORKSPACE_HOST or sockets in the container"
}

install > "$work/install.out"
if ! grep -Fxq "Data directory: $data" "$work/install.out" || ! grep -Fxq "Workspace directory: $ws" "$work/install.out"; then
  fail 'install did not report the two directories'
fi
id=$(container station)
check_image initial "$id"
check_limits initial "$work/install.out" "$default_cpus" "$default_mib"
verify_web initial
verify_container initial "$id"
[[ $(stat -c '%u %a' "$data/station") == '1000 700' && $(stat -c '%u %a' "$ws") == '1000 750' ]] ||
  fail 'owners or modes of the two host directories'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$id" bash -ec 'touch "$HOME/smoke-home" /workspace/smoke-workspace && mkdir /workspace/smoke-ws' ||
  fail 'writes to HOME and /workspace'
if ((EUID == 0)); then
  [[ -f $data/station/home/smoke-home && -f $ws/smoke-workspace && -d $ws/smoke-ws ]] || fail 'container writes did not reach the host'
  printf 'from the host\n' > "$ws/smoke-ws/host-file"
  chown 1000:1000 "$ws/smoke-ws/host-file"
  "${engine[@]}" exec "$id" grep -qx 'from the host' /workspace/smoke-ws/host-file || fail 'a host write did not reach the container'
fi
bundle=$("${engine[@]}" exec "$id" node /opt/polyforge/bootstrap/bundle.mjs check) || fail 'Bundle check (control socket) failed'
python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["current"] and info["latest"], info' "$bundle" ||
  fail "unexpected Bundle check result: $bundle"
printf 'PASS: HOME 0700, two host directories, sockets on the data directory, Bundle check %s\n' "$bundle"
install > "$work/install.out"
[[ $(container station) == "$id" ]] || fail 'repeat install replaced the station container'
check_limits repeat "$work/install.out" "$default_cpus" "$default_mib"
# Limits changed with docker update survive a reinstall without --cpus/--memory;
# given values replace them.
"${engine[@]}" update --cpus 2 --memory 3000m --memory-swap 3000m "$id" >/dev/null || fail 'docker update of the limits'
install > "$work/install.out"
check_limits kept "$work/install.out" 2 3000
check_image kept "$(container station)"
install --cpus 1 --memory 2g > "$work/install.out"
check_limits given "$work/install.out" 1 2048
check_image given "$(container station)"
verify_web given
"${engine[@]}" rm -fv "$(container station)" >/dev/null
if [[ $scheme == https ]]; then "${engine[@]}" rm -fv "$(container caddy)" >/dev/null; fi
install > "$work/install.out"
new_id=$(container station)
check_image recreated "$new_id"
check_limits recreated "$work/install.out" "$default_cpus" "$default_mib"
[[ $new_id != "$id" ]] || fail 'station container was not recreated'
verify_container recreated "$new_id"
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$new_id" bash -ec 'test -f "$HOME/smoke-home" && test -f /workspace/smoke-workspace && test -d /workspace/smoke-ws' ||
  fail 'data or workspace content lost after recreation'
verify_web recreated
printf 'PASS: local %s install (%s), repeat install without replacement, recreation and data retention\n' "$scheme" "$mode"
