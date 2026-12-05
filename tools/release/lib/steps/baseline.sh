#!/usr/bin/env bash
# baseline: the Docker state before anything of this run exists: container names, volumes, networks (docker-restore
# compares against these), images (reported only) and every running container with its start time (docker-restore
# proves no in-use container was restarted, pf286-dev-bundle-http excepted after a Caddyfile change).
# Leftovers of an earlier run of this same version (names PFX*) are removed first: only this version's runs make them.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

note "清掉同版本早先运行残留：名字以 $PFX 开头的容器、卷、网络（只此前缀，pf286-dev-bundle-http 不在其内）"
dry || cleanup_prefix "$PFX"
note "docker ps -a / volume ls / network ls / image ls / 运行中容器的 StartedAt → $W/baseline-{containers,volumes,networks,images,started}.txt"
if dry; then exit 0; fi
docker_inventory "$W/baseline"
grep -q "^/$BUNDLE_HTTP " "$W/baseline-started.txt" || die "$BUNDLE_HTTP 没在运行"
say "基线：容器 $(wc -l < "$W/baseline-containers.txt")，卷 $(wc -l < "$W/baseline-volumes.txt")，网络 $(wc -l < "$W/baseline-networks.txt")，运行中 $(wc -l < "$W/baseline-started.txt")"
