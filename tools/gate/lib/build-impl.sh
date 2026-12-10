#!/usr/bin/env bash
# build-impl.sh REV DIR: another TS implementation for G4, REV of this repository runnable without a checkout: the JS
# side of REV (git archive) under DIR/tree with its own locked dependencies (npm ci), its pf bundled into DIR/pf, the
# full commit in DIR/REV, written last (a DIR without it is an interrupted build: built again).
set -euo pipefail
(( $# == 2 )) || { echo 'usage: build-impl.sh REV DIR' >&2; exit 2; }
rev=$(git rev-parse --verify "$1^{commit}")
dir=$2
rm -rf "$dir"
mkdir -p "$dir/tree"
git archive "$rev" package.json package-lock.json tsconfig.base.json packages apps workflows skills | tar -x -C "$dir/tree"
(cd "$dir/tree" && npm ci --prefer-offline --ignore-scripts --no-audit --no-fund)
# the real node: pf's shebang runs under a test's throwaway HOME, where a version manager's shim finds no configuration
node=$(node -e 'process.stdout.write(process.execPath)')
"$node" "$dir/tree/packages/pf-cli/scripts/build.mjs" --outfile "$dir/pf" --shebang "$node"
printf '%s\n' "$rev" > "$dir/REV"
