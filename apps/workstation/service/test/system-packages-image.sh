#!/bin/bash
# carries: apps/workstation/service/system-packages.ts
# End to end on a real container: the host's base image (no compiler), root, the real apt-get and Ubuntu sources
# (needs the network). Three containers on one state directory bound from a temporary directory:
#   1 install   — 系统软件包 installs build-essential (下载源 国内镜像, the default), gcc compiles and runs;
#   2 rebuilt   — a new container: the list names build-essential, the container lacks it, the start reinstalls it
#                 (下载源 官方源 this time), gcc runs again;
#   3 nonroot   — as uid 1000: not-root, nothing runs.
#   system-packages-image.sh IMAGE        (PF_E2E_PREFIX names the containers, default pf-system-packages-e2e-)
# The checkout and TMPDIR are bound by path: both must be paths the Docker daemon sees too (a daemon on another host or
# in another mount namespace sees its own /tmp; point TMPDIR at a directory both sides share).
set -euo pipefail
image=${1:?usage: system-packages-image.sh IMAGE}
prefix=${PF_E2E_PREFIX:-pf-system-packages-e2e-}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/pf-system-packages-e2e.XXXXXX")
trap 'docker rm -f "${prefix}install" "${prefix}rebuilt" "${prefix}nonroot" > /dev/null 2>&1 || true; rm -rf "$work"' EXIT
mkdir -p "$work/state"
node=/opt/polyforge/node/bin/node
run() { # run NAME USER [ARGS…]: the driver in a new container
  local name=$1 user=$2
  shift 2
  docker run --rm --name "$prefix$name" --user "$user" --entrypoint "$node" \
    -v "$repo:/src:ro" -v "$work:/work" -w /src/apps/workstation/service "$image" \
    --conditions=source --disable-warning=ExperimentalWarning test/system-packages-image.ts "$@"
}
run install 0:0 install /work/state
printf '%s\n' '{"mirror":"official"}' > "$work/state/host-env.json"
run rebuilt 0:0 rebuilt /work/state
chmod -R a+rwX "$work"
run nonroot 1000:1000 nonroot /work/state
echo 'system-packages-image: ok'
