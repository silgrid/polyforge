#!/usr/bin/env bash
# toolchain-fingerprint.sh ROOT: the toolchain a test result holds for, one "key<TAB>value" line each (owner 12-05:
# defined here only): lock (sha256 of ROOT/package-lock.json, the workspaces' one lockfile), node, npm, go (the versions
# on PATH), playwright (ROOT/node_modules/playwright-core's version and the entries of PLAYWRIGHT_BROWSERS_PATH, default
# ~/.cache/ms-playwright; the release kit points it at its deps/playwright). A missing part prints "-".
# Then the environment: the env.* lines of workflows/_shared/scripts/env-fingerprint (beside this kit) for ROOT's
# declaration — umask, user, HOME, container engine, the declared tools' paths — so a result recorded under
# another environment is never reused; a script that cannot answer prints "env.error" (never equal to a good record).
# Readers: lib/common.sh gate_fingerprint (the release verify step's and precheck --gates' records, per-check reuse in
# lib/verify-items.sh) and, for the gates of a dev session, their run-g.sh (it calls this file, README「复用」).
# No release config is read: it runs anywhere a checkout is.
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
envfp=$(dirname -- "${BASH_SOURCE[0]}")/../../../workflows/_shared/scripts/env-fingerprint
bash "$envfp" "$root" 2> /dev/null || printf 'env.error\t%s\n' "$(date -u +%s%N)"
