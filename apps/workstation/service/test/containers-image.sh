#!/bin/bash
# The container engine end to end (test/containers-image.ts) in a privileged host container, network allowed:
#   test/containers-image.sh HOST_IMAGE [smoke|full|unprivileged]
# HOST_IMAGE is a host image (kiri/Containerfile); this tree's enter-station.sh and bootloader (built here for the
# image's architecture; the engine gate is its `engine-gate`) are laid over it (a throwaway image), so the run checks
# the gate as this tree ships it. The container starts as root with
# PF_STATION_USER=0:0 (the host runs as root only) and --privileged, so the entrypoint starts the gate and stays root;
# the driver, bundled into one file with esbuild, runs as the CMD. Names come from PF_CONTAINERS_E2E_PREFIX (default
# pf-containers-e2e-$$): <prefix>host image, <prefix>state volume, <prefix>run container; all removed afterwards. Mode
# unprivileged drops --privileged. Prints the JSON report on stdout, progress on stderr.
set -euo pipefail
image=$1
mode=${2:-full}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
prefix=${PF_CONTAINERS_E2E_PREFIX:-pf-containers-e2e-$$-}
work=$(mktemp -d)
cleanup() {
  docker rm -f "${prefix}run" > /dev/null 2>&1 || true
  docker volume rm "${prefix}state" > /dev/null 2>&1 || true
  docker image rm "${prefix}host:e2e" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cp "$root/apps/workstation/kiri/enter-station.sh" "$work/"
arch=$(docker image inspect --format '{{.Architecture}}' "$image")
(cd "$root" && GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -o "$work/bootloader" ./cmd/bootloader)
cat > "$work/Containerfile" <<EOF
FROM $image
USER root
COPY --chmod=0555 enter-station.sh /opt/polyforge/bootstrap/enter-station.sh
COPY --chmod=0555 bootloader /opt/polyforge/bootstrap/bootloader
USER node
EOF
docker build -q -t "${prefix}host:e2e" -f "$work/Containerfile" "$work" > /dev/null
"$root/node_modules/.bin/esbuild" --bundle --platform=node --format=esm --conditions=source --log-level=warning \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
  "$here/containers-image.ts" --outfile="$work/containers-e2e.mjs"
docker volume create "${prefix}state" > /dev/null
privileged=(--privileged)
[[ $mode == unprivileged ]] && privileged=()
docker create --name "${prefix}run" "${privileged[@]}" --init --user 0:0 -e PF_STATION_USER=0:0 \
  --mount "type=volume,src=${prefix}state,dst=/var/lib/polyforge/station" \
  "${prefix}host:e2e" node /tmp/containers-e2e.mjs "$mode" > /dev/null
docker cp "$work/containers-e2e.mjs" "${prefix}run:/tmp/containers-e2e.mjs"
docker start -a "${prefix}run"
