#!/usr/bin/env bash
set -euo pipefail
unset NODE_ENV
umask 077
kit=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
# shellcheck source=lib/entry.sh
. "$kit/lib/entry.sh"
case ${1:-} in
  init) exec node "$kit/lib/dev-bundle-local.mjs" "$PUBLIC_DEV_KEY_ID" "$@" ;;
  stage|promote|resume|rollback)
    [[ ${2:-} == /* && -d $2 && ! -L $2 ]] || die 'expected an initialized absolute local workspace'
    exec flock -n -E 1 -- "$2" node "$kit/lib/dev-bundle-local.mjs" "$PUBLIC_DEV_KEY_ID" "$@" ;;
  *) die 'usage: dev-bundle-local.sh init WORKSPACE PUBLIC_KEY KEY_ID | stage WORKSPACE VERSION PACKER_OUTPUT < PRIVATE_KEY | promote|resume|rollback WORKSPACE VERSION' ;;
esac
