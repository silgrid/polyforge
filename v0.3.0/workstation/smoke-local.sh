#!/usr/bin/env bash
# Opt-in smoke for the local Docker engine: install a cached linux/amd64
# workstation image with install-workstation.sh, then check login, HOME,
# --mount binds, the Bundle check, repeat install and recreation.
set -euo pipefail
umask 077
scheme=http
case ${1:-} in
  --https) scheme=https; shift ;;
esac
[[ $# == 1 ]] || { printf 'Usage: %s [--https] REPO:TAG|REPO@sha256:DIGEST\n' "$0" >&2; exit 1; }
image_ref=$1
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
unset DOCKER_CONTEXT
engine=(docker --host unix:///var/run/docker.sock)
fail() { printf 'Smoke: %s\n' "$1" >&2; exit 1; }
identity=$("${engine[@]}" image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image_ref") ||
  fail "cannot inspect $image_ref locally (offline smoke)"
read -r expected_image platform <<< "$identity"
[[ $expected_image =~ ^sha256:[a-f0-9]{64}$ && $platform == linux/amd64 ]] || fail 'workstation image must be Linux amd64'
printf 'Workstation image (offline) ref=%s id=%s\n' "$image_ref" "$expected_image"
tmp=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
work=$(mktemp -d -- "$tmp/pf-station-smoke.XXXXXXXX")
data="$work/install data"
ro="$work/reference 'docs' \$example"
rw=$work/projects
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
  rm -rf -- "$work" || failed=1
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
mkdir "$ro" "$rw"
printf 'reference fixture\n' > "$ro/reference"
# A read-only source only has to be readable by uid 1000.
chmod 0755 "$ro"
chmod 0644 "$ro/reference"
# The container user node (uid 1000) must own a writable --mount source.
mounts=(--mount "$ro:/workspace/reference:ro")
if [[ $(id -u) == 0 ]]; then chown 1000:1000 "$rw"; fi
if [[ $(stat -c %u "$rw") == 1000 ]]; then
  mounts+=(--mount "$rw:/workspace/projects:rw")
else
  rw=''
  printf 'Smoke: no uid 1000 directory available; skipping the rw --mount check\n'
fi
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
# shellcheck disable=SC2016 # Verify a literal Compose-like reference survives Docker transport.
key='workstation-local-smoke-${LITERAL}:$ fixture'
ws_host=127.0.0.1
if [[ $scheme == https ]]; then ws_host=workstation.localhost; fi
origin=$scheme://$ws_host:$port
install() {
  printf '%s\n' "$key" | "$here/install-workstation.sh" --scheme "$scheme" --host "$ws_host" --port "$port" \
    --data-dir "$data" "${mounts[@]}" --offline --image "$image_ref" --key-stdin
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
request=(curl -q --noproxy '*' --max-time 5 -sS)
if [[ $scheme == https ]]; then request+=(--resolve "$ws_host:$port:127.0.0.1" --cacert "$work/ca.crt"); fi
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

install
id=$(container station)
check_image initial "$id"
verify_web initial
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$id" bash -ec '
  test "$HOME" = /var/lib/polyforge/station/home
  test "$(getent passwd node | cut -d: -f6)" = "$HOME"
  test "$(stat -c %a "$HOME")" = 700
  test -s /workspace/reference/reference
  ! touch /workspace/reference/should-not-exist 2>/dev/null
  touch "$HOME/smoke-home" /workspace/smoke-volume
' || fail 'HOME, workspace volume or read-only --mount check in the container'
if [[ -n $rw ]]; then
  "${engine[@]}" exec "$id" touch /workspace/projects/write-test
  [[ -f $rw/write-test ]] || fail 'rw --mount write did not reach the host'
fi
[[ ! -e $ro/should-not-exist ]] || fail 'ro --mount accepted a write'
bundle=$("${engine[@]}" exec "$id" node /opt/polyforge/bootstrap/bundle.mjs check) || fail 'Bundle check failed'
python3 -c 'import json, sys; info = json.loads(sys.argv[1]); assert info["current"] and info["latest"], info' "$bundle" ||
  fail "unexpected Bundle check result: $bundle"
printf 'PASS: HOME 0700 on the state volume, --mount binds, Bundle check %s\n' "$bundle"
install
[[ $(container station) == "$id" ]] || fail 'repeat install replaced the station container'
"${engine[@]}" rm -fv "$(container station)" >/dev/null
if [[ $scheme == https ]]; then "${engine[@]}" rm -fv "$(container caddy)" >/dev/null; fi
install
new_id=$(container station)
check_image recreated "$new_id"
[[ $new_id != "$id" ]] || fail 'station container was not recreated'
# shellcheck disable=SC2016 # Expanded by the container shell.
"${engine[@]}" exec "$new_id" bash -ec 'test -f "$HOME/smoke-home" && test -f /workspace/smoke-volume && test "$(stat -c %a "$HOME")" = 700' ||
  fail 'state or workspace volume content lost after recreation'
if [[ -n $rw ]]; then "${engine[@]}" exec "$new_id" test -f /workspace/projects/write-test; fi
verify_web recreated
printf 'PASS: local %s install, repeat install without replacement, recreation and data retention\n' "$scheme"
