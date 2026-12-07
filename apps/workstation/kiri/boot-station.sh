#!/bin/bash
# The image's CMD, part of stage 0 (boot/CONTRACT.md §I1.1): take the state volume's supervisor lock for the
# container's lifetime, then exec the bootloader (bundle.mjs boot), which checks the lock is held (§I1.12 B1). Invoked
# as pf (the /usr/local/bin/pf link) it runs the selected release's pf through `bundle.mjs run-pf`. Node is called by
# its absolute path, never through PATH.
set -euo pipefail
# What this script makes (components/, the lock, HOME) stays private; what it execs gets 022, so files the host's
# processes make are readable by other users and containers, as on any machine (private files set their own modes).
umask 077

node=/opt/polyforge/node/bin/node
bootstrap=/opt/polyforge/bootstrap/bundle.mjs
if [[ ${0##*/} == pf ]]; then
  umask 022
  exec "$node" --disable-warning=ExperimentalWarning "$bootstrap" run-pf "$@"
fi

state=${PF_STATION_STATE:-/var/lib/polyforge/station}
components=$state/components
mkdir -p "$components"
# Keep this lock (fd 9) for the lifetime of the container; the file name is the one dev.22–25 images lock too, so
# old and new images never share a state volume at the same time.
exec 9>>"$components/supervisor.lock"
flock --nonblock 9

# HOME (image ENV and passwd entry) is on the state volume. Volumes created before it moved there do not have it yet.
install -d -m 0700 "$HOME"

umask 022
exec "$node" --disable-warning=ExperimentalWarning "$bootstrap" boot
