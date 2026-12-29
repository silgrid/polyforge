#!/usr/bin/env bash
# windows-fixture.sh OUT.exe APP_DIR: an installer that fake-7za.sh unpacks.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/\$PLUGINSDIR"
tar -cf "$work/\$PLUGINSDIR/app-64.7z" -C "$2" .
tar -cf "$1" -C "$work" "\$PLUGINSDIR"
