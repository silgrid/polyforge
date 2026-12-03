#!/bin/sh
# Runs test/host-env-image.ts in a base image B container: real mise installs through host-env.ts, network allowed.
#   test/host-env-image.sh IMAGE [china|official|cancel|all]   (PF_HOST_ENV_CONTAINER names the container)
# Prints the JSON report on stdout and one progress line per operation on stderr; the container is removed afterwards.
set -eu
image=$1
mode=${2:-all}
service=$(cd "$(dirname "$0")/.." && pwd)
name=${PF_HOST_ENV_CONTAINER:-pf-host-env-test-$$}
docker create --name "$name" "$image" node --disable-warning=ExperimentalWarning /opt/pf-service/test/host-env-image.ts "$mode" > /dev/null
trap 'docker rm -f "$name" > /dev/null 2>&1 || true' EXIT
docker cp "$service" "$name:/opt/pf-service"
docker start -a "$name"
