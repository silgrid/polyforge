#!/bin/bash
set -euo pipefail

if [[ $# != 2 || ! $2 =~ ^[0-9a-f]{64}$ ]]; then
  printf 'Usage: bash %s ZIP EXPECTED_SHA256 (64 lowercase hex digits)\n' "$0" >&2
  exit 2
fi
if [[ $(/usr/bin/uname -s) != Darwin ]] || [[ $(/usr/sbin/sysctl -n hw.optional.arm64) != 1 ]]; then
  printf 'Run this check on an Apple Silicon Mac.\n' >&2
  exit 2
fi

zip=$1
[[ $zip = /* ]] || zip=$PWD/$zip
printf 'zip=%s\n' "$zip"
/usr/bin/sw_vers
checksum=$(/usr/bin/shasum -a 256 < "$zip")
actual=${checksum%% *}
printf 'expected_sha256=%s\nactual_sha256=%s\n' "$2" "$actual"
if [[ $actual != "$2" ]]; then
  printf 'ZIP checksum mismatch.\n' >&2
  exit 1
fi

work=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/polyforge-mac.XXXXXXXX")
trap '/bin/rm -rf -- "$work"' EXIT
/usr/bin/ditto --qtn -x -k "$zip" "$work"
app="$work/Polyforge Client.app"
if [[ ! -d $app || -L $app ]]; then
  printf 'Expected a top-level Polyforge Client.app bundle.\n' >&2
  exit 1
fi

codesign_exit=0
/usr/bin/codesign --verify --deep --strict --verbose=2 "$app" || codesign_exit=$?
printf 'codesign_exit=%d\n' "$codesign_exit"

spctl_status_exit=0
spctl_status=$(LC_ALL=C /usr/sbin/spctl --status 2>&1) || spctl_status_exit=$?
printf '%s\nspctl_status_exit=%d\n' "$spctl_status" "$spctl_status_exit"
spctl_exit=0
/usr/sbin/spctl --assess --type execute --verbose=4 "$app" || spctl_exit=$?
printf 'spctl_exit=%d\n' "$spctl_exit"

if (( codesign_exit != 0 )); then
  exit "$codesign_exit"
fi
if (( spctl_exit != 0 )); then
  exit "$spctl_exit"
fi
if (( spctl_status_exit != 0 )) || [[ $spctl_status != 'assessments enabled' ]]; then
  printf 'Could not confirm that Gatekeeper assessments are enabled.\n' >&2
  exit 1
fi
