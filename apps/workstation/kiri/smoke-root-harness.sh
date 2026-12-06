#!/usr/bin/env bash
# Opt-in smoke on the local Docker engine (polyforge#286 dev.31, b16②): a host that runs as root installs Pi and
# Claude Code through 设置 → Harness and starts a session on each, in a real container of a cached host image. The
# container is run as the Linux installer's override runs it — root with PF_STATION_USER=0:0, IS_SANDBOX=1 and
# HOME=/root, through the image's enter-station.sh and tini (--init), the state directory and the workspace bound from
# directories root owns and the state's home bound at /root (polyforge#321) — with no network: the station (this tree's service, run from source) and an https npm registry holding
# the two harness packages both listen on the container's 127.0.0.1 (smoke-root-harness.mjs, which names its checks;
# the packages are the service's fake Pi and fake Claude, so no model is ever called). The service and its packages are
# mounted as base/test-in-image.sh mounts them: apps/ read-only at /v, the root's packages/, node_modules/ (the root
# `npm ci`) and workflows/ read-only under /tmp, a copy of workstation/ and client/src/shared/ under /tmp/v. The
# registry's certificate is made here (openssl, for 127.0.0.1, one day) and only the station trusts it
# (NODE_EXTRA_CA_CERTS).
#   workstation/kiri/smoke-root-harness.sh IMAGE
# SMOKE_NAME names the container (default polyforge-root-harness-<pid>); it is removed at the end, and so is the work
# directory under TMPDIR (a directory the Docker daemon sees) unless SMOKE_OUT names where the checks, the station's
# log and the registry's requests are kept. Exit status: 0 when every check passed, 1 otherwise.
set -euo pipefail
umask 022
[[ $# == 1 ]] || { printf 'Usage: %s REPO:TAG|REPO@sha256:DIGEST\n' "$0" >&2; exit 1; }
image=$1
name=${SMOKE_NAME:-polyforge-root-harness-$$}
[[ $name =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || { printf 'SMOKE_NAME must be a Docker name\n' >&2; exit 1; }
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
apps=$(cd -- "$here/../.." && pwd -P)
root=$(cd -- "$apps/.." && pwd -P)
unset DOCKER_CONTEXT
engine=(docker --host unix:///var/run/docker.sock)
fail() { printf 'smoke-root-harness: %s\n' "$1" >&2; exit 1; }
[[ $("${engine[@]}" image inspect --format '{{.Os}}' "$image") == linux ]] || fail "cannot inspect $image locally (offline smoke)"
[[ -d $root/node_modules/@polyforge ]] || fail "run npm ci at $root first (the service imports the workspace packages)"
command -v openssl >/dev/null || fail 'openssl is needed for the registry certificate'
work=$(mktemp -d -- "$(cd -- "${TMPDIR:-/tmp}" && pwd -P)/smoke-root-harness.XXXXXXXX")
out=${SMOKE_OUT:-$work/out}
cleanup() {
  "${engine[@]}" rm -f "$name" >/dev/null 2>&1 || true
  if [[ -n ${SMOKE_OUT:-} ]]; then rm -rf -- "$work/state" "$work/workspace" "$work/fixture"; rmdir -- "$work" 2>/dev/null || true; else rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p -- "$work/state" "$work/workspace" "$work/fixture" "$out"
# the installer's directories: root's own, the workspace 0750, station/home 0700 (install-workstation.sh)
chmod 0750 "$work/workspace"
mkdir -m 0700 -- "$work/state/home"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 \
  -keyout "$work/fixture/key.pem" -out "$work/fixture/cert.pem" >/dev/null 2>&1 || fail 'openssl could not make the certificate'
chmod 0644 "$work/fixture/key.pem"
mounts=(--mount "type=bind,src=$apps,dst=/v,readonly" --mount "type=bind,src=$work/fixture,dst=/fixture,readonly"
  --mount "type=bind,src=$out,dst=/out" --mount "type=bind,src=$work/state,dst=/var/lib/polyforge/station"
  --mount "type=bind,src=$work/state/home,dst=/root"
  --mount "type=bind,src=$work/workspace,dst=/workspace")
for dir in packages node_modules workflows; do mounts+=(--mount "type=bind,src=$root/$dir,dst=/tmp/$dir,readonly"); done
printf 'smoke-root-harness: %s as root (PF_STATION_USER=0:0, IS_SANDBOX=1, HOME=/root), container %s, output %s\n' "$image" "$name" "$out"
rc=0
# shellcheck disable=SC2016 # expanded inside the container
"${engine[@]}" run --rm --pull=never --network none --init --name "$name" --user 0:0 \
  --env PF_STATION_USER=0:0 --env IS_SANDBOX=1 --env HOME=/root "${mounts[@]}" \
  --entrypoint /opt/polyforge/bootstrap/enter-station.sh "$image" bash -c '
  set -euo pipefail
  # HOME is /root, the state'"'"'s home bound there; the copy is base/test-in-image.sh'"'"'s
  install -d -m 0700 "$HOME"
  mkdir -p /tmp/v/client/src && cp -a /v/workstation /tmp/v/ && cp -a /v/client/src/shared /tmp/v/client/src/
  rm -rf /tmp/v/workstation/service/node_modules
  exec /opt/polyforge/node/bin/node --disable-warning=ExperimentalWarning --conditions=source \
    /tmp/v/workstation/kiri/smoke-root-harness.mjs --apps /tmp/v --fixture /fixture --out /out' || rc=$?
if [[ -f $out/checks.json ]]; then
  # shellcheck disable=SC2016 # a JavaScript template literal
  node -e 'const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); for (const x of c) console.log(`${x.ok ? "PASS" : "FAIL"} ${x.name}`)' "$out/checks.json"
fi
if ((rc)); then printf 'smoke-root-harness: FAILED (exit %d)\n' "$rc" >&2; exit 1; fi
printf 'smoke-root-harness: ok\n'
