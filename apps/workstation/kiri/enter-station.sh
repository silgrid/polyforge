#!/bin/bash
# The image's entrypoint. The image runs as node: then, or without
# PF_STATION_USER, it runs the command unchanged. Both long-running starts
# enter it as root with PF_STATION_USER=UID:GID, the host user: the Linux
# installer's Compose file (the user who ran the installer) and the Mac's
# kiri/start.mjs (0:0, root, since dev.31). Then it becomes that user and runs
# the command (boot-station.sh) in its own place, so tini (`init`) stays PID 1
# and passes signals to the bootstrap. bundle.mjs does the same for a root
# `docker exec`.
#
# UID 0 runs as root itself (root's own group, whatever the GID), with root's
# passwd home moved to HOME. Any other UID is given to node (passwd and group),
# so id, whoami, getent, git and ssh resolve it and its passwd home is HOME on
# the state volume; another entry with that UID is dropped, a group that
# already has the GID is kept. The container's own paths node owned in the
# image follow it; the two mounts (state and workspace) are never re-owned
# here: the installer hands the state directory to this user, the workspace
# directory is the user's own.
#
# In a privileged container (CAP_SYS_ADMIN in this root shell's effective set) it first starts the engine gate,
# engine-gate.mjs, as root in its own session: Kiri's engine runs as root, the launcher that supervises it as the
# station user. The gate's socket /run/polyforge/engine.sock is that user's (0600, root's for a 0:0 install): every
# process of the station user reaches it, a step agent included (engine-gate.mjs says what it runs). Not privileged,
# or started without PF_STATION_USER (the image's own user), there is no gate and the engine stays off.
# shellcheck disable=SC2016 # The awk programs are single-quoted on purpose.
set -euo pipefail
if [[ $(id -u) != 0 || -z ${PF_STATION_USER-} ]]; then exec "$@"; fi

die() { printf 'enter-station: %s\n' "$1" >&2; exit 1; }
target=$PF_STATION_USER
if [[ ! $target =~ ^(0|[1-9][0-9]{0,9}):(0|[1-9][0-9]{0,9})$ ]] || ((BASH_REMATCH[1] >= 4294967295 || BASH_REMATCH[2] >= 4294967295)); then
  die "PF_STATION_USER must be UID:GID, not '$target'"
fi
uid=${BASH_REMATCH[1]} gid=${BASH_REMATCH[2]}
[[ $HOME == /* ]] || die 'HOME must be an absolute path'

# start_gate: the engine gate, when this root shell may mount (a privileged container); its log lines go to the
# container log. A gate that cannot start leaves the engine off, never the host.
start_gate() {
  local caps
  caps=$(awk '$1 == "CapEff:" { print $2 }' /proc/self/status)
  [[ $caps =~ ^[0-9a-f]{1,16}$ ]] && (((16#$caps >> 21) & 1)) || return 0
  setsid -f /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/engine-gate.mjs \
    --state "${PF_STATION_STATE:-/var/lib/polyforge/station}" --owner "$uid:$gid" < /dev/null || true
}

# rewrite FILE AWK-PROGRAM ARGS...: FILE replaced by the program's output, mode 0644.
rewrite() {
  local file=$1
  shift
  if ! { awk -F: -v OFS=: "$@" > "$file.pf-new" && chmod 0644 "$file.pf-new" && mv -f -- "$file.pf-new" "$file"; }; then
    die "cannot rewrite $file"
  fi
}

if ((uid == 0)); then
  if [[ $(getent passwd 0 | cut -d: -f6) != "$HOME" ]]; then
    rewrite /etc/passwd -v home="$HOME" '$3 == 0 && !done { $6 = home; done = 1 } { print }' /etc/passwd
  fi
  start_gate
  exec "$@"
fi

old=$(getent passwd node | cut -d: -f3,4) || die 'the image has no node user'
if [[ $old != "$uid:$gid" ]]; then
  rewrite /etc/passwd -v uid="$uid" -v gid="$gid" \
    '$1 == "node" { $3 = uid; $4 = gid; print; next } $3 != uid { print }' /etc/passwd
  rewrite /etc/group -v gid="$gid" \
    'NR == FNR { if ($3 == gid && $1 != "node") taken = 1; next } $1 == "node" && !taken { $3 = gid } { print }' /etc/group /etc/group
  find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /var/lib/polyforge/station -o -path /workspace \) -prune \
    -o -uid "${old%:*}" -exec chown -h "$uid:$gid" {} + || die 'cannot hand the image paths of node over'
fi
start_gate
exec setpriv --reuid "$uid" --regid "$gid" --clear-groups -- "$@"
