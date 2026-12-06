#!/usr/bin/env bash
# Builds the images the migration e2e (../run.sh) runs, from the Containerfiles beside this script:
#   <prefix>sshd:<tag>  Ubuntu 24.04 + sshd, the ssh client and git (a source machine, an old container, a target host)
#   <prefix>dind:<tag>  Ubuntu 24.04 + docker.io and sshd (a machine with its own Docker; /var/lib/docker not a volume)
# Usage: build.sh [--prefix P] [--tag T] [--rebuild]. Default prefix pf286-d29-migx-e2e-, tag 2 (raised whenever a
# Containerfile changes: 2 brought git into sshd). An image that already exists is kept unless --rebuild (apt needs the
# network only while building). Prints both names and sizes.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
prefix=pf286-d29-migx-e2e- tag=2 rebuild=no
while (($#)); do
  case $1 in
    --prefix) prefix=$2; shift 2 ;; --tag) tag=$2; shift 2 ;; --rebuild) rebuild=yes; shift ;;
    *) sed -n '2,7p' "$0" >&2; exit 2 ;;
  esac
done
for name in sshd dind; do
  image=$prefix$name:$tag
  if [[ $rebuild == no ]] && docker image inspect "$image" > /dev/null 2>&1; then continue; fi
  echo "build.sh: building $image" >&2
  docker build -q --label "org.polyforge.e2e=migx" -f "$here/$name.Containerfile" -t "$image" "$here" > /dev/null
done
for name in sshd dind; do docker image ls --format '{{.Repository}}:{{.Tag}} {{.Size}}' "$prefix$name:$tag"; done
