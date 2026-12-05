#!/usr/bin/env bash
# toolchain-fingerprint.sh ROOT: the toolchain a test result holds for, one "key<TAB>value" line each (owner 12-05:
# defined here only): lock (sha256 of ROOT/package-lock.json, the workspaces' one lockfile), node, npm, go (the versions
# on PATH), playwright (ROOT/node_modules/playwright-core's version and the entries of PLAYWRIGHT_BROWSERS_PATH, default
# ~/.cache/ms-playwright; the release kit points it at its deps/playwright). A missing part prints "-".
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
