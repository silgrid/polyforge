#!/usr/bin/env bash
# Opt-in smoke for the local Docker engine: install a cached linux/amd64 host
# image with install-workstation.sh, then check login, HOME, the host user (the
# user who runs the installer: id, passwd entry, tini as PID 1,
# IS_SANDBOX for root only, git, ssh, npm's global prefix in HOME), the two host
# directories (owners, content in both directions, PF_STATION_WORKSPACE_HOST),
# the Unix sockets on the bound data directory, the Bundle status (stage 0: running
# and ready; works before anything is published to the channel), a repeat install,
# the resource limits (70 % default, kept after docker update, given values), the
# privileged station with the image's engine gate listening (dev.31; the image must
# carry kiri/engine-gate.mjs) and the recreation of the container with its data kept.
#   --https        HTTPS front on workstation.localhost
#   --http-remote  HTTP on a host name that is not loopback (published on
#                  127.0.0.1 with --bind); needs a station that accepts HTTP
#                  on any address
# SMOKE_PORT sets the host port (default: a free one; 80 checks an HTTP origin without a port).
# SMOKE_SUDO_USER=UID:GID runs the installer as through sudo from that user
# (SUDO_UID, SUDO_GID; needs root), who is then the host user; by default the
# host user is this user. SMOKE_WORKSPACE_OWNER=UID:GID makes the workspace
# directory first, owned by that user (needs root, and a root host user when it
# is another user): its owner does not change the host user. By default the
# installer makes it, for the host user.
# SMOKE_AIHUB=1 passes --aihub to the first install and checks its `AIHub:`
# line (running, or failed with a code) right before the last line.
# SMOKE_UPGRADE=VERSION also upgrades the Bundle through a root `docker exec`
# (the Compose file starts the container as root) and checks that station/
# holds nothing but the host user's files afterwards.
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
owner=${SMOKE_SUDO_USER:-$(id -u):$(id -g)}
[[ $owner =~ ^[0-9]+:[0-9]+$ ]] || fail 'SMOKE_SUDO_USER must be UID:GID'
ws_owner=${SMOKE_WORKSPACE_OWNER:-$owner}
[[ $ws_owner =~ ^[0-9]+:[0-9]+$ ]] || fail 'SMOKE_WORKSPACE_OWNER must be UID:GID'
# The host user writes in /workspace: a workspace of another user needs a root host user.
[[ $ws_owner == "$owner" || ${owner%:*} == 0 ]] || fail 'SMOKE_WORKSPACE_OWNER of another user needs a root host user'
sudo_env=()
if [[ -n ${SMOKE_SUDO_USER:-} ]]; then sudo_env=(SUDO_UID="${owner%:*}" SUDO_GID="${owner#*:}"); fi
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
  # station/ and the workspace belong to the host user: anyone else removes them as root in the image.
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
if [[ -n ${SMOKE_WORKSPACE_OWNER:-} ]]; then
  mkdir -m 0755 "$ws"
  chown "$ws_owner" "$ws"
fi
install() {
  printf '%s\n' "$key" | env -u SUDO_UID -u SUDO_GID "${sudo_env[@]}" "$here/install-workstation.sh" --scheme "$scheme" \
    --host "$ws_host" --port "$port" --data-dir "$data" --workspace-dir "$ws" "${extra[@]}" --offline --image "$image_ref" "$@" --key-stdin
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
  # Privileged since dev.31 (compose.linux.yaml): the entrypoint started the container engine's gate as root.
  [[ $("${engine[@]}" container inspect --format '{{.HostConfig.Privileged}}' "$(container station)") == true ]] ||
    fail "$phase: the station is not privileged"
  "${engine[@]}" exec "$(container station)" test -S /run/polyforge/engine.sock || fail "$phase: no engine gate in the station"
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
# verify_owned PHASE: every entry in station/ is the host user's, also after a
# `docker exec` as root (bundle.mjs and pf become the host user first).
verify_owned() {
  local stray
  stray=$(find "$data/station" \( ! -user "${owner%:*}" -o ! -group "${owner#*:}" \) -print -quit)
  [[ -z $stray ]] || fail "$1: $stray is not the host user's"
}
# verify_user PHASE ID: the bootstrap runs as the host user (the user who ran
# the installer) under tini, with IS_SANDBOX for root only; as that user id,
# whoami, getent, git (a repository made on the host), ssh and npm -g (into
# ~/.local) work and what it writes in /workspace is that user's on the host.
verify_user() {
  # As the host user: /proc/PID/environ of its own process (root may not read it without CAP_SYS_PTRACE).
  # shellcheck disable=SC2016 # Expanded by the container shell.
  "${engine[@]}" exec --user "$owner" "$2" bash -ec '
    test "$(cat /proc/1/comm)" = docker-init
    boot=
    for p in /proc/[0-9]*; do
      if [[ $(tr "\0" " " < "$p/cmdline" 2>/dev/null) == "/opt/polyforge/node/bin/node --disable-warning=ExperimentalWarning /opt/polyforge/bootstrap/bundle.mjs boot " ]]; then boot=$p; break; fi
    done
    p=${boot:?no bootstrap process}
    # The entrypoint ran it in its own place: a child of tini.
    test "$(awk "/^PPid:/ { print \$2 }" "$p/status")" = 1
    test "$(awk "/^Uid:/ { print \$2 } /^Gid:/ { print \$2 }" "$p/status" | paste -sd:)" = "$1"
    tr "\0" "\n" < "$p/environ" > "$HOME/.smoke-environ"
    if [[ ${1%:*} == 0 ]]; then grep -qx IS_SANDBOX=1 "$HOME/.smoke-environ"; else ! grep -q ^IS_SANDBOX= "$HOME/.smoke-environ"; fi
    grep -qx PF_STATION_USER="$1" "$HOME/.smoke-environ"
    rm "$HOME/.smoke-environ"
  ' smoke "$owner" || fail "$1: the bootstrap's user, init or IS_SANDBOX"
  # shellcheck disable=SC2016 # Expanded by the container shell.
  "${engine[@]}" exec --user "$owner" "$2" bash -ec '
    test "$(id -u):$(id -g)" = "$1"
    name=$(whoami)
    test "$(getent passwd "$(id -u)" | cut -d: -f1,6)" = "$name:$HOME"
    touch /workspace/smoke-owner
    git -C /workspace/smoke-repo status --porcelain > /dev/null
    git -C /workspace/smoke-repo -c user.name=smoke -c user.email=smoke@example.test commit -q --allow-empty -m smoke
    # OpenSSH resolves the user and %d (its home) from the passwd entry, not from HOME.
    ssh -G -o "UserKnownHostsFile=%d/.ssh/known_hosts" 127.0.0.1 2>/dev/null > "$HOME/.smoke-ssh"
    grep -qx "user $name" "$HOME/.smoke-ssh"
    grep -qx "userknownhostsfile $HOME/.ssh/known_hosts" "$HOME/.smoke-ssh"
    rm "$HOME/.smoke-ssh"
    test "$(npm --logs-max=0 config get prefix)" = "$HOME/.local"
    pkg=$(mktemp -d)
    printf "%s\n" "{\"name\":\"pf-smoke-tool\",\"version\":\"1.0.0\",\"bin\":{\"pf-smoke-tool\":\"cli.js\"}}" > "$pkg/package.json"
    printf "%s\n" "#!/usr/bin/env node" "console.log(\"smoke tool\")" > "$pkg/cli.js"
    (cd "$pkg" && npm --logs-max=0 pack --silent > /dev/null)
    npm --logs-max=0 install --global --offline --no-audit --no-fund "$pkg/pf-smoke-tool-1.0.0.tgz" > /dev/null
    test "$(command -v pf-smoke-tool)" = "$HOME/.local/bin/pf-smoke-tool"
    test "$(pf-smoke-tool)" = "smoke tool"
    npm --logs-max=0 uninstall --global pf-smoke-tool > /dev/null
    rm -rf "$pkg"
  ' smoke "$owner" || fail "$1: id, whoami, getent, git, ssh or npm as the host user"
  [[ $(stat -c %u:%g "$ws/smoke-owner") == "$owner" ]] || fail "$1: a file the host user wrote in /workspace is not the host user's on the host"
  printf 'PASS: %s host user %s (workspace of %s): bootstrap under tini, id, getent, git, ssh, npm -g in HOME, workspace files the host user'"'"'s\n' \
    "$1" "$owner" "$ws_owner"
}

if [[ ${SMOKE_AIHUB:-} == 1 ]]; then install --aihub > "$work/install.out"; else install > "$work/install.out"; fi
grep -Fxq "The host runs as $(if [[ ${owner%:*} == 0 ]]; then printf root; else printf 'uid %s gid %s' "${owner%:*}" "${owner#*:}"; fi), the user who runs this installer; the workspace directory belongs to $(if [[ ${ws_owner%:*} == 0 ]]; then printf root; else printf 'uid %s gid %s' "${ws_owner%:*}" "${ws_owner#*:}"; fi)." "$work/install.out" ||
  fail "install did not name the host user $owner and the workspace owner $ws_owner"
if [[ ${SMOKE_AIHUB:-} == 1 ]]; then
  aihub_line=$(tail -n2 "$work/install.out" | head -n1)
  [[ $aihub_line =~ ^AIHub:\ (running|failed\ [a-z0-9-]{1,64})$ ]] || fail "--aihub: the line before the last is '$aihub_line'"
  printf 'PASS: --aihub install succeeded with %s\n' "$aihub_line"
fi
if ! grep -Fxq "Data directory: $data" "$work/install.out" || ! grep -Fxq "Workspace directory: $ws" "$work/install.out"; then
  fail 'install did not report the two directories'
fi
id=$(container station)
check_image initial "$id"
check_limits initial "$work/install.out" "$default_cpus" "$default_mib"
verify_web initial
verify_container initial "$id"
[[ $(stat -c '%u:%g %a' "$data/station") == "$owner 700" && $(stat -c %u:%g "$ws") == "$ws_owner" ]] ||
  fail 'owners or modes of the two host directories'
# A repository made on the host by the host user: git in the container accepts it as the same user.
git init -q "$ws/smoke-repo"
if ((EUID == 0)); then chown -R "$owner" "$ws/smoke-repo"; fi
verify_user initial "$id"
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec --user "$owner" "$id" bash -ec 'touch "$HOME/smoke-home" /workspace/smoke-workspace && mkdir /workspace/smoke-ws' ||
  fail 'writes to HOME and /workspace'
if ((EUID == 0)); then
  [[ -f $data/station/home/smoke-home && -f $ws/smoke-workspace && -d $ws/smoke-ws ]] || fail 'container writes did not reach the host'
  printf 'from the host\n' > "$ws/smoke-ws/host-file"
  chown "$owner" "$ws/smoke-ws/host-file"
  "${engine[@]}" exec "$id" grep -qx 'from the host' /workspace/smoke-ws/host-file || fail 'a host write did not reach the container'
fi
# `bundle.mjs status` (boot/CONTRACT.md §I1.18.1) reads only the state volume; `check` asks the channel (I4), which has
# nothing for a release that is not published yet.
bundle=$("${engine[@]}" exec "$id" node /opt/polyforge/bootstrap/bundle.mjs status) || fail 'Bundle status failed'
python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["live"] and info["state"] == "running" and info["running"]["ready"], info' "$bundle" ||
  fail "unexpected Bundle status: $bundle"
printf 'PASS: HOME 0700, two host directories, sockets on the data directory, Bundle status %s\n' "$bundle"
# Both ran as root (docker exec's default here); pf too: the image links it to boot-station.sh, which runs bundle.mjs.
"${engine[@]}" exec "$id" pf --json version > /dev/null || fail 'pf through a root docker exec'
verify_owned 'root docker exec of bundle.mjs status and pf'
if [[ -n ${SMOKE_UPGRADE:-} ]]; then
  upgrade=$("${engine[@]}" exec "$id" node /opt/polyforge/bootstrap/bundle.mjs upgrade "$SMOKE_UPGRADE") ||
    fail "Bundle upgrade to $SMOKE_UPGRADE: $upgrade"
  python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["status"] == "upgraded", info' "$upgrade" ||
    fail "unexpected Bundle upgrade result: $upgrade"
  verify_owned "root docker exec of bundle.mjs upgrade $SMOKE_UPGRADE"
  printf 'PASS: Bundle upgrade through a root docker exec %s; station/ is the host user'"'"'s\n' "$upgrade"
fi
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
verify_user recreated "$new_id"
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$new_id" bash -ec 'test -f "$HOME/smoke-home" && test -f /workspace/smoke-workspace && test -d /workspace/smoke-ws' ||
  fail 'data or workspace content lost after recreation'
verify_web recreated
printf 'PASS: local %s install (%s), repeat install without replacement, recreation and data retention\n' "$scheme" "$mode"
