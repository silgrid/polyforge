#!/usr/bin/env bash
# toolchain-fingerprint.sh ROOT
# When env-fingerprint.sh fails, env.error carries a timestamp, so that such a record never equals another.
set -uo pipefail
root=${1:?usage: toolchain-fingerprint.sh ROOT}
lock=$(sha256sum "$root/package-lock.json" 2> /dev/null | cut -d ' ' -f1)
pw=$(jq -r .version "$root/node_modules/playwright-core/package.json" 2> /dev/null)
browsers=$(find "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" -mindepth 1 -maxdepth 1 -printf '%f\n' 2> /dev/null |
  LC_ALL=C sort | paste -sd, -)
printf 'lock\t%s\n' "${lock:--}"
printf 'node\t%s\n' "$(node --version 2> /dev/null || echo -)"
printf 'npm\t%s\n' "$(npm --version 2> /dev/null || echo -)"
printf 'go\t%s\n' "$(go version 2> /dev/null || echo -)"
printf 'playwright\t%s %s\n' "${pw:--}" "${browsers:--}"
envfp=$(dirname -- "${BASH_SOURCE[0]}")/env-fingerprint.sh
bash "$envfp" "$root" 2> /dev/null || printf 'env.error\t%s\n' "$(date -u +%s%N)"
