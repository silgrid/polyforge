#!/usr/bin/env bash
# carries: workstation/service/migrations.ts, workstation/service/migration-ssh.ts, workstation/service/migration-samehost.ts, workstation/service/migration-scripts.ts
# 数据迁移 between two "machines" in throwaway containers, against the real station (migx.test.mjs): builds the images
# when missing (images/build.sh), then runs the tests in the foreground. Needs root, Docker (privileged containers for
# the Docker-in-Docker machine), Node 24 and Pi (its package directory is copied into each target host as its harness;
# the model is migrate-v02/e2e/models.mjs, nothing leaves the machine: the containers sit on an --internal network).
# Usage: run.sh [--prefix P] [--only cross|machine] [--pi DIR]
#   --prefix  the name of every image, container, network and volume starts with it (default pf286-d29-migx-e2e-)
#   --only    one of the two tests (each removes what it made; a run killed midway is swept by the next one)
#   --pi      Pi's package directory (default: the package of the `pi` on PATH)
# Exit 0 when every test passed. Images stay for the next run (images/build.sh prints their sizes).
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
prefix=pf286-d29-migx-e2e- only='' pi=''
while (($#)); do
  case $1 in
    --prefix) prefix=$2; shift 2 ;; --only) only=$2; shift 2 ;; --pi) pi=$2; shift 2 ;;
    *) sed -n '3,11p' "$0" >&2; exit 2 ;;
  esac
done
[[ $prefix =~ ^[a-z0-9][a-z0-9_.-]*-$ ]] || { echo "run.sh: --prefix must be a lowercase docker name ending in '-'" >&2; exit 2; }
if [[ -z $pi ]]; then
  pi=$(readlink -f "$(command -v pi)")
  while [[ $pi != / && ! -f $pi/package.json ]]; do pi=$(dirname "$pi"); done
fi
[[ -f $pi/package.json && -f $pi/dist/bundle/cli.js ]] || { echo "run.sh: no Pi package at '$pi' (--pi DIR)" >&2; exit 2; }

# What an earlier run killed midway left (only this prefix's names and this e2e's label).
sweep() {
  local -a ids
  mapfile -t ids < <(docker ps -aq --filter label=org.polyforge.e2e=migx --filter "name=^${prefix}")
  ((${#ids[@]} == 0)) || docker rm -f "${ids[@]}" > /dev/null
  mapfile -t ids < <(docker network ls -q --filter label=org.polyforge.e2e=migx --filter "name=^${prefix}")
  ((${#ids[@]} == 0)) || docker network rm "${ids[@]}" > /dev/null
  mapfile -t ids < <(docker volume ls -q --filter label=org.polyforge.e2e=migx --filter "name=^${prefix}")
  ((${#ids[@]} == 0)) || docker volume rm "${ids[@]}" > /dev/null
}
sweep
trap sweep EXIT
"$here/images/build.sh" --prefix "$prefix" >&2
PF_MIGX_PREFIX=$prefix PF_MIGX_PI=$pi PF_MIGX_ONLY=$only \
  node --disable-warning=ExperimentalWarning --test --test-concurrency=1 --test-timeout=1500000 "$here/migx.test.mjs"
