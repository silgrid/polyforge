#!/usr/bin/env bash
# Opt-in smoke of the Mac path on the local Docker engine: run a cached host
# image as Kiri does (start.mjs runLocal: --init, --privileged --user 0:0 with
# PF_STATION_USER=1000:1000 since dev.31, the two named volumes, a loopback
# port), then check that the image's user, the bootstrap and the station are
# node 1000:1000 under tini, that enter-station.sh rewrote no line of
# /etc/passwd (1000:1000 is node itself), that the image's engine gate listens
# for node (its socket node's, 0600), that a plain `docker exec` is root (the
# container is entered as root) while `docker exec --user node` is node, and
# that the Mac app's update — a plain `docker exec ID node bundle.mjs
# check|upgrade` (client/src/main/local-workstation.ts), which becomes
# PF_STATION_USER first — with SMOKE_UPGRADE=VERSION also the upgrade, leaves
# only node's files in the state volume. Every resource is named SMOKE_NAME-* (default
# polyforge-kiri-smoke-<pid>) and removed at the end.
set -euo pipefail
umask 077
[[ $# == 1 ]] || { printf 'Usage: %s REPO:TAG|REPO@sha256:DIGEST\n' "$0" >&2; exit 1; }
image=$1
name=${SMOKE_NAME:-polyforge-kiri-smoke-$$}
[[ $name =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || { printf 'SMOKE_NAME must be a Docker name\n' >&2; exit 1; }
unset DOCKER_CONTEXT
engine=(docker --host unix:///var/run/docker.sock)
fail() { printf 'Smoke: %s\n' "$1" >&2; exit 1; }
bundle=/opt/polyforge/bootstrap/bundle.mjs
cleanup() {
  "${engine[@]}" rm -f "$name" >/dev/null 2>&1 || true
  "${engine[@]}" volume rm "$name-state" "$name-workspace" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ $("${engine[@]}" image inspect --format '{{.Config.User}}' "$image") == node ]] || fail 'the image does not run as node'
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
origin=http://127.0.0.1:$port
PF_STATION_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
export PF_STATION_PASSWORD
"${engine[@]}" volume create "$name-state" >/dev/null
"${engine[@]}" volume create "$name-workspace" >/dev/null
image_passwd=$("${engine[@]}" run --rm --pull never --network none --entrypoint cat "$image" /etc/passwd) ||
  fail "cannot read the image's /etc/passwd"
"${engine[@]}" run --detach --rm --init --privileged --user 0:0 --name "$name" --pull never --publish "127.0.0.1:$port:30141/tcp" \
  --mount "type=volume,src=$name-state,dst=/var/lib/polyforge/station" \
  --mount "type=volume,src=$name-workspace,dst=/workspace" \
  --env "PF_STATION_ORIGIN=$origin" --env PF_STATION_USER=1000:1000 --env PF_STATION_PASSWORD "$image" >/dev/null
for ((attempt = 0; attempt < 90; attempt++)); do
  [[ $(curl -q --noproxy '*' --max-time 2 -sS -o /dev/null -w '%{http_code}' "$origin/api/web-auth" 2>/dev/null) == 200 ]] && break
  sleep 1
done
((attempt < 90)) || fail "the station did not answer at $origin"

[[ $("${engine[@]}" exec "$name" id -u) == 0 ]] || fail 'a plain docker exec is not root'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec --user node "$name" bash -ec '
  test "$(id -u):$(id -g)" = 1000:1000 || { echo "docker exec --user node runs as $(id -u):$(id -g)" >&2; exit 1; }
  test "$(node -p "process.getuid()")" = 1000 || { echo "node runs as another user" >&2; exit 1; }
  # Stage 0 (boot-station.sh execs bundle.mjs boot in place of the entrypoint) under tini, and stage 1 (supervise.mjs).
  stage0= stage1=
  for p in /proc/[0-9]*; do
    cmd=$(tr "\0" " " < "$p/cmdline" 2>/dev/null) || continue
    if [[ $cmd == *" /opt/polyforge/bootstrap/bundle.mjs boot " ]]; then
      stage0=$(awk "/^Uid:/ { print \$2 } /^PPid:/ { ppid = \$2 } END { print ppid }" "$p/status" | paste -sd:)
    elif [[ $cmd == *"/station/launcher/supervise.mjs"* ]]; then
      stage1=$(awk "/^Uid:/ { print \$2 }" "$p/status")
    fi
  done
  [[ $stage0 == 1000:1 && $stage1 == 1000 ]] || { echo "stage 0 uid:ppid ${stage0:-none}, stage 1 uid ${stage1:-none}" >&2; exit 1; }
' || fail 'docker exec, node, stage 0 or stage 1 does not run as node 1000 under tini'
[[ $("${engine[@]}" exec "$name" cat /etc/passwd) == "$image_passwd" ]] || fail 'enter-station.sh rewrote /etc/passwd'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$name" bash -ec '
  test "$(stat -c "%u:%g %a %F" /run/polyforge/engine.sock)" = "1000:1000 600 socket"
  for p in /proc/[0-9]*; do
    [[ $(tr "\0" " " < "$p/cmdline" 2>/dev/null) == "/opt/polyforge/node/bin/node /opt/polyforge/bootstrap/engine-gate.mjs "* ]] || continue
    test "$(awk "/^Uid:/ { print \$2 }" "$p/status")" = 0
    exit 0
  done
  exit 1
' || fail 'the engine gate does not listen as root for node'
check=$("${engine[@]}" exec "$name" node "$bundle" check) || fail 'bundle.mjs check through docker exec'
printf 'Bundle check through docker exec: %s\n' "$check"
if [[ -n ${SMOKE_UPGRADE:-} ]]; then
  upgrade=$("${engine[@]}" exec "$name" node "$bundle" upgrade "$SMOKE_UPGRADE") || fail "bundle.mjs upgrade $SMOKE_UPGRADE: $upgrade"
  python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["status"] == "upgraded", info' "$upgrade" ||
    fail "unexpected upgrade result: $upgrade"
  printf 'Bundle upgrade through docker exec: %s\n' "$upgrade"
fi
stray=$("${engine[@]}" run --rm --pull never --network none --user 0:0 --name "$name-find" --entrypoint find \
  --mount "type=volume,src=$name-state,dst=/state,readonly" "$image" /state \( ! -user 1000 -o ! -group 1000 \) -print -quit) ||
  fail 'cannot list the state volume'
[[ -z $stray ]] || fail "not node's after docker exec: $stray"
printf 'PASS: Mac path (privileged, entered as root): stage 0, stage 1 and docker exec --user node run as node, a plain exec is root, passwd untouched, the engine gate listens for node; the state volume is node'"'"'s after bundle.mjs %s\n' \
  "${SMOKE_UPGRADE:+check and upgrade }${SMOKE_UPGRADE:-check}"
