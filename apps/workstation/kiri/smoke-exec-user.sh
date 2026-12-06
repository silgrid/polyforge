#!/usr/bin/env bash
# Opt-in smoke of the Mac path on the local Docker engine: run a cached host
# image as Kiri does (start.mjs runLocal: --init, --privileged --user 0:0 with
# PF_STATION_USER=0:0, IS_SANDBOX=1 and HOME=/root — the host runs as root
# only —, the two named volumes, the state volume's home bound to /root, a
# loopback port), then check that the bootstrap and the station are root under
# tini with IS_SANDBOX=1 and root's passwd home at HOME=/root, the same
# directory as the state volume's home, that the image's engine gate listens as root (its socket
# root's, 0600), that a plain `docker exec` is root and so is the migration
# pump's `docker exec -i --user 0:0` into a root 0700 directory, that pf, git
# and ssh work in the host's own files, that the Mac app's update — a plain
# `docker exec ID node bundle.mjs check|upgrade` (client/src/main/local-workstation.ts),
# root with PF_STATION_USER=0:0 — with SMOKE_UPGRADE=VERSION also the upgrade,
# works, that start.mjs's offline `status` (offlineArgs) answers once the
# container stopped, and that a file in ~ is still there in a new container.
# New volumes are handed to root and the home is made with start.mjs's own
# handArgs and homeArgs, after which no file of uid 1000 is left outside the
# engine's data. start.mjs's arguments are read from start.mjs itself, with
# this image's platform and this smoke's volume names. Every resource is named
# SMOKE_NAME-* (default polyforge-kiri-smoke-<pid>) and removed at the end.
set -euo pipefail
umask 077
[[ $# == 1 ]] || { printf 'Usage: %s REPO:TAG|REPO@sha256:DIGEST\n' "$0" >&2; exit 1; }
image=$1
name=${SMOKE_NAME:-polyforge-kiri-smoke-$$}
[[ $name =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || { printf 'SMOKE_NAME must be a Docker name\n' >&2; exit 1; }
unset DOCKER_CONTEXT
engine=(docker --host unix:///var/run/docker.sock)
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
fail() { printf 'Smoke: %s\n' "$1" >&2; exit 1; }
bundle=/opt/polyforge/bootstrap/bundle.mjs
state=/var/lib/polyforge/station
cleanup() {
  "${engine[@]}" rm -f "$name" >/dev/null 2>&1 || true
  "${engine[@]}" volume rm "$name-state" "$name-workspace" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ $("${engine[@]}" image inspect --format '{{.Config.User}}' "$image") == node ]] || fail 'the image does not run as node'
platform=$("${engine[@]}" image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
# start_args KIND [ARG...]: start.mjs's exported docker arguments (KIND hand: handArgs(image, ARG); home:
# homeArgs(image); offline: offlineArgs(image, ARG...)) for this image, its platform and this smoke's volumes,
# NUL-terminated.
start_args() {
  # shellcheck disable=SC2016 # A JavaScript program.
  node --input-type=module -e '
    const [start, image, platform, name, kind, ...rest] = process.argv.slice(1);
    const mod = await import(start);
    const args = kind === "hand" ? mod.handArgs(image, rest[0]) : kind === "home" ? mod.homeArgs(image) : mod.offlineArgs(image, rest);
    for (const arg of args) {
      process.stdout.write(`${arg === "linux/arm64" ? platform : arg.replace(/src=polyforge-kiri-(state|workspace),/, `src=${name}-$1,`)}\0`);
    }
  ' "$here/start.mjs" "$image" "$platform" "$name" "$@"
}
# docker_start KIND [ARG...]: runs those arguments.
docker_start() {
  local -a args=()
  local arg
  while IFS= read -r -d '' arg; do args+=("$arg"); done < <(start_args "$@")
  ((${#args[@]})) || fail "cannot read start.mjs's $1 arguments"
  "${engine[@]}" "${args[@]}"
}
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
origin=http://127.0.0.1:$port
PF_STATION_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
export PF_STATION_PASSWORD
"${engine[@]}" volume create "$name-state" >/dev/null
"${engine[@]}" volume create "$name-workspace" >/dev/null
# As start.mjs stateHome: the state volume's home, bound to /root.
home=$("${engine[@]}" volume inspect --format '{{.Mountpoint}}' "$name-state")/home
[[ $home == /* ]] || fail "the engine did not report the state volume's directory"
# run_host: the long-running host container as start.mjs runLocal starts it.
run_host() {
  "${engine[@]}" run --detach --rm --init --privileged --user 0:0 --name "$name" --pull never --publish "127.0.0.1:$port:30141/tcp" \
    --mount "type=volume,src=$name-state,dst=$state" \
    --mount "type=volume,src=$name-workspace,dst=/workspace" \
    --mount "type=bind,src=$home,dst=/root" \
    --env "PF_STATION_ORIGIN=$origin" --env PF_STATION_USER=0:0 --env IS_SANDBOX=1 --env HOME=/root \
    --env PF_STATION_PASSWORD "$image" >/dev/null
  for ((attempt = 0; attempt < 180; attempt++)); do
    [[ $(curl -q --noproxy '*' --max-time 2 -sS -o /dev/null -w '%{http_code}' "$origin/api/web-auth" 2>/dev/null) == 200 ]] && return 0
    sleep 1
  done
  fail "the station did not answer at $origin"
}
stop_host() {
  "${engine[@]}" stop --time 90 "$name" >/dev/null
  for ((attempt = 0; attempt < 60; attempt++)); do
    "${engine[@]}" container inspect "$name" >/dev/null 2>&1 || return 0
    sleep 1
  done
  fail 'the stopped container was not removed'
}
# as_root_once COMMAND: COMMAND in a one-shot root container on both volumes, entered as the host is (0:0).
as_root_once() {
  "${engine[@]}" run --rm --pull never --network none --init --user 0:0 --env PF_STATION_USER=0:0 \
    --mount "type=volume,src=$name-state,dst=$state" --mount "type=volume,src=$name-workspace,dst=/workspace" \
    --entrypoint /opt/polyforge/bootstrap/enter-station.sh "$image" bash -c "$1"
}

# As start.mjs launch does before every container: hand the volumes to root unless that is done (new volumes copy the
# image's node-owned directories).
[[ $(docker_start hand check) == unhanded ]] || fail "start.mjs's handover check did not find node's volumes"
started=$(date +%s%N)
[[ $(docker_start hand hand) == handed ]] || fail "start.mjs's handover did not finish"
printf 'Handover of the volumes: %s ms\n' "$((($(date +%s%N) - started) / 1000000))"
[[ $(docker_start hand check) == handed ]] || fail 'the handover did not leave its mark'
docker_start home || fail "start.mjs's homeArgs did not make the state volume's home"

image_passwd=$("${engine[@]}" run --rm --pull never --network none --entrypoint cat "$image" /etc/passwd) ||
  fail "cannot read the image's /etc/passwd"
run_host

[[ $("${engine[@]}" exec "$name" id -u) == 0 ]] || fail 'a plain docker exec is not root'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$name" bash -ec '
  # Stage 0 (boot-station.sh execs bundle.mjs boot in place of the entrypoint) under tini, and stage 1 (supervise.mjs).
  stage0= stage1= sandbox=
  for p in /proc/[0-9]*; do
    cmd=$(tr "\0" " " < "$p/cmdline" 2>/dev/null) || continue
    if [[ $cmd == *" /opt/polyforge/bootstrap/bundle.mjs boot " ]]; then
      stage0=$(awk "/^Uid:/ { print \$2 } /^PPid:/ { ppid = \$2 } END { print ppid }" "$p/status" | paste -sd:)
    elif [[ $cmd == *"/station/launcher/supervise.mjs"* ]]; then
      stage1=$(awk "/^Uid:/ { print \$2 }" "$p/status")
      sandbox=$(tr "\0" "\n" < "$p/environ" | grep -x IS_SANDBOX=1 || true)
    fi
  done
  [[ $stage0 == 0:1 && $stage1 == 0 && $sandbox == IS_SANDBOX=1 ]] ||
    { echo "stage 0 uid:ppid ${stage0:-none}, stage 1 uid ${stage1:-none}, ${sandbox:-no IS_SANDBOX}" >&2; exit 1; }
  test "$HOME" = /root
  test "$(getent passwd 0 | cut -d: -f6)" = /root
  test "$(stat -c %d:%i /root)" = "$(stat -c %d:%i /var/lib/polyforge/station/home)"
  echo smoke > /root/.smoke-home
' || fail 'stage 0 or stage 1 does not run as root under tini with IS_SANDBOX=1 and HOME=/root, the state volume'"'"'s home'
diff <(grep -v '^root:' <<< "$image_passwd") <("${engine[@]}" exec "$name" grep -v '^root:' /etc/passwd) >/dev/null ||
  fail 'enter-station.sh rewrote another line of /etc/passwd than root'"'"'s'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$name" bash -ec '
  test "$(stat -c "%u:%g %a %F" /run/polyforge/engine.sock)" = "0:0 600 socket"
  for p in /proc/[0-9]*; do
    [[ $(tr "\0" " " < "$p/cmdline" 2>/dev/null) == "/opt/polyforge/node/bin/node /opt/polyforge/bootstrap/engine-gate.mjs "* ]] || continue
    test "$(awk "/^Uid:/ { print \$2 }" "$p/status")" = 0
    exit 0
  done
  exit 1
' || fail 'the engine gate does not listen as root for root'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$name" bash -ec '
  pf version >/dev/null
  git init -q /workspace/repo
  git -C /workspace/repo -c user.name=smoke -c user.email=smoke@example.invalid commit -q --allow-empty -m smoke
  git -C /workspace/repo status --short
  install -d -m 0700 ~/.ssh
  printf "Host smoke\n  HostName 192.0.2.1\n" > ~/.ssh/config
  ssh -G smoke 2>/dev/null | grep -qx "hostname 192.0.2.1"
  install -d -m 0700 /workspace/v02-import
' || fail 'pf, git or ssh does not work as root'
# shellcheck disable=SC2016 # Expanded by the container shell.
printf 'smoke part' | "${engine[@]}" exec -i --user 0:0 "$name" sh -c 'cat >> "$1"' _ /workspace/v02-import/.part-smoke ||
  fail "the migration pump's exec cannot write into a root 0700 directory"
[[ $("${engine[@]}" exec "$name" stat -c '%u:%g %s' /workspace/v02-import/.part-smoke) == '0:0 10' ]] || fail 'the pumped part is not root'"'"'s'
check=$("${engine[@]}" exec "$name" node "$bundle" check) || fail 'bundle.mjs check through docker exec'
printf 'Bundle check through docker exec: %s\n' "$check"
if [[ -n ${SMOKE_UPGRADE:-} ]]; then
  upgrade=$("${engine[@]}" exec "$name" node "$bundle" upgrade "$SMOKE_UPGRADE") || fail "bundle.mjs upgrade $SMOKE_UPGRADE: $upgrade"
  python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["status"] == "upgraded", info' "$upgrade" ||
    fail "unexpected upgrade result: $upgrade"
  printf 'Bundle upgrade through docker exec: %s\n' "$upgrade"
fi
stop_host
status=$(docker_start offline status) || fail "start.mjs's offline status failed"
python3 -c 'import json, sys; info = json.loads(sys.argv[1].splitlines()[-1]); assert info["abi"] == 1 and info["live"] is False, info' "$status" ||
  fail "unexpected offline status: $status"
# The workspace volume's own directory is left out: while that volume is empty, Docker copies the image's /workspace
# (node's) onto it at every mount, so a new volume's directory is node's again when the host starts (harmless: root
# writes there, and git checks a repository's own directories).
stray=$(as_root_once "find $state /workspace -xdev \\( -path $state/containers/home -o -path $state/containers/lib \\) -prune -o -uid 1000 ! -path /workspace -print -quit") ||
  fail 'cannot list the volumes'
[[ -z $stray ]] || fail "still node's: $stray"
# A new container (an image swap starts one) sees the same ~.
[[ $(as_root_once 'cat /var/lib/polyforge/station/home/.smoke-home') == smoke ]] || fail "~ did not outlive the container"
run_host
[[ $("${engine[@]}" exec "$name" cat /root/.smoke-home) == smoke ]] || fail "a new container's /root lost ~"
"${engine[@]}" exec "$name" ssh -G smoke 2>/dev/null | grep -qx 'hostname 192.0.2.1' || fail "a new container's ~/.ssh/config is gone"
stop_host
printf 'PASS: Mac path as root: stage 0, stage 1 and docker exec run as root with IS_SANDBOX=1 and HOME=/root (the state volume'"'"'s home, kept by a new container), the engine gate listens as root, pf, git, ssh and the pump'"'"'s exec work; offline status answers; no file of node'"'"'s left after bundle.mjs %s\n' \
  "${SMOKE_UPGRADE:+check and upgrade }${SMOKE_UPGRADE:-check}"
