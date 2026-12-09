#!/usr/bin/env bash
set -euo pipefail
unset NODE_ENV
umask 022
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
case ${1:-} in
  snapshot|init) exec node "$here/lib/dev-target.mjs" "$@" ;;
  publish|verify|rollback)
    [[ ${2:-} == /* && -d $2 && ! -L $2 ]] || exit 1
    exec flock -n -E 1 "$2" node "$here/lib/dev-target.mjs" "$@" ;;
  *) echo 'usage: dev-target.sh snapshot LEGACY | init TARGET CONTRACT LEGACY | publish TARGET CONTRACT CHANNEL_DIR | verify|rollback TARGET CONTRACT' >&2; exit 1 ;;
esac
