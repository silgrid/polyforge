#!/bin/bash
# compat-probe.sh --image IMAGE [--prefix PREFIX] [--dind-image IMAGE] [--workspace DIR]
# Probes, on the machine it runs on, each known way the host's container engine (Kiri) differs from Docker
# (README.md「在主机里用容器：和 Docker 的差异」) and prints one JSON line per item:
#   {"id":"<item>","result":"same"|"differs"|"untested","detail":"<what it saw>"}
# "same" is Docker's behaviour, "differs" the listed difference. IMAGE: a local image with sh and cat (nothing is
# pulled). It makes only containers, networks and volumes named PREFIX… (default pf-compat-probe-) and removes them
# by name on exit, also when interrupted. dind-name needs --dind-image (a Docker-in-Docker image that runs dockerd, run
# privileged); without it the item is untested. Exit 0 once every item ran (whatever the results), 1 when a probe
# could not run, 2 usage.
set -uo pipefail

image='' prefix='pf-compat-probe-' dind='' workspace=/workspace
usage() { printf 'usage: compat-probe.sh --image IMAGE [--prefix PREFIX] [--dind-image IMAGE] [--workspace DIR]\n' >&2; exit 2; }
while (($#)); do
  case $1 in
    --image|--prefix|--dind-image|--workspace) (($# >= 2)) || usage ;;&
    --image) image=$2; shift 2 ;;
    --prefix) prefix=$2; shift 2 ;;
    --dind-image) dind=$2; shift 2 ;;
    --workspace) workspace=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ -n $image ]] || usage
# Lower case: Docker refuses upper-case repository and volume names; the trailing dash keeps names apart from others.
[[ $prefix =~ ^[a-z0-9][a-z0-9_.-]*-$ ]] || usage

net=${prefix}net box=${prefix}box machine=${prefix}dind volume=${prefix}dind-docker
work=$(mktemp -d) || exit 1
# shellcheck disable=SC2317 # cleanup runs from the EXIT trap
cleanup() {
  docker rm -f "$box" "$machine" >/dev/null 2>&1
  docker network rm "$net" >/dev/null 2>&1
  docker volume rm "$volume" >/dev/null 2>&1
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

failed=0
json() { node -e 'process.stdout.write(JSON.stringify({ id: process.argv[1], result: process.argv[2], detail: process.argv[3] }) + "\n")' "$@"; }
broke() { json "$1" untested "$2"; failed=1; }

# save-oci: Docker 25+ writes index.json and oci-layout; Kiri's own CLI writes manifest.json and blobs only (the host's
# docker wrapper completes it).
if docker save "$image" -o "$work/save.tar" 2>"$work/err"; then
  if tar -tf "$work/save.tar" | grep -qx index.json; then json save-oci same 'the archive has index.json'
  else json save-oci differs 'the archive has no index.json (Kiri'"'"'s own docker save)'; fi
else broke save-oci "docker save failed: $(tail -n1 "$work/err")"; fi

# network-bridge: Docker brings a new network's bridge up with the network; Kiri when the first container joins.
bindable() { python3 -I -c 'import socket, sys; socket.socket().bind((sys.argv[1], 0))' "$1" 2>/dev/null; }
if docker network create "$net" >/dev/null 2>"$work/err"; then
  gateway=$(docker network inspect "$net" --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
  if [[ -z $gateway ]]; then broke network-bridge 'the new network names no gateway'
  elif bindable "$gateway"; then json network-bridge same "the gateway $gateway is bound before any container joins"
  else json network-bridge differs "the gateway $gateway cannot be bound before the first container joins (EADDRNOTAVAIL)"; fi
  docker network rm "$net" >/dev/null 2>&1
else broke network-bridge "docker network create failed: $(tail -n1 "$work/err")"; fi

# dind-name: an image saved here, loaded into Docker in Docker, runs by its name.
if [[ -z $dind ]]; then json dind-name untested 'no --dind-image'
elif ! docker volume create "$volume" >/dev/null 2>"$work/err" ||
    ! docker run -d --privileged --network none --name "$machine" -v "$volume:/var/lib/docker" "$dind" >/dev/null 2>>"$work/err"; then
  broke dind-name "the Docker-in-Docker machine did not start: $(tail -n1 "$work/err")"
else
  up=0
  for _ in $(seq 90); do docker exec "$machine" docker info >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
  if ((!up)); then broke dind-name 'dockerd in the machine never came up'
  elif ! docker save "$image" | docker exec -i "$machine" docker load >/dev/null 2>"$work/err"; then
    broke dind-name "docker load failed: $(tail -n1 "$work/err")"
  elif docker exec "$machine" docker run --rm "$image" true >/dev/null 2>"$work/err"; then
    json dind-name same "the loaded $image runs by its name"
  else json dind-name differs "the loaded $image is listed but not found by its name: $(grep -m1 . "$work/err")"; fi
fi

# ps-engine: the host's own engine shows in the process list, as another engine would to a tool that looks for one.
if listing=$(ps -A -ww -o args= 2>"$work/err"); then
  if grep -Eq '(^|/)kiri daemon( |$)' <<<"$listing"; then json ps-engine differs 'ps lists the host'"'"'s own kiri daemon'
  else json ps-engine same 'ps lists no kiri daemon'; fi
else broke ps-engine "ps failed: $(tail -n1 "$work/err")"; fi

# userns-workspace: a user namespace that maps only uid 0 reaches the workspace only when root owns it.
if unshare --map-root-user ls "$workspace" >/dev/null 2>"$work/err"; then
  json userns-workspace same "unshare --map-root-user lists $workspace"
elif grep -q 'Permission denied' "$work/err"; then
  json userns-workspace differs "unshare --map-root-user cannot list $workspace ($(stat -c '%a %u:%g' "$workspace"))"
else broke userns-workspace "unshare failed: $(tail -n1 "$work/err")"; fi

# init-pid1: docker run --init runs docker-init as PID 1; Kiri runs kiri-init.
if pid1=$(docker run --rm --init --name "$box" "$image" cat /proc/1/comm 2>"$work/err"); then
  if [[ $pid1 == docker-init ]]; then json init-pid1 same 'PID 1 is docker-init'
  else json init-pid1 differs "PID 1 is $pid1"; fi
else broke init-pid1 "docker run --init failed: $(tail -n1 "$work/err")"; fi

# build-container: read only; Kiri's docker build runs BuildKit in a container docker ps -a lists.
if names=$(docker ps -a --format '{{.Names}}' 2>"$work/err"); then
  if grep -q '^buildx_buildkit_' <<<"$names"; then json build-container differs 'docker ps -a lists a BuildKit container (buildx_buildkit_…)'
  else json build-container untested 'no BuildKit container listed (none made yet, or the builder runs inside the engine)'; fi
else broke build-container "docker ps failed: $(tail -n1 "$work/err")"; fi

exit "$failed"
