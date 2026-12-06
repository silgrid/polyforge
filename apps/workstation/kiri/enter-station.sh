#!/bin/bash
# The image's entrypoint. The image runs as node: then, or without
# PF_STATION_USER, it runs the command unchanged. Both long-running starts
# enter it as root with PF_STATION_USER=0:0, the host user: the host runs as
# root only (README 主机用户), from the Linux installer's Compose file and the
# Mac's kiri/start.mjs alike. It stays root and runs the command in its own
# place, so tini (`init`) stays PID 1 and passes signals to the bootstrap.
# Any other PF_STATION_USER is refused (exit 1), before anything changes.
#
# Root's passwd home follows HOME: both long-running starts set HOME=/root
# (station/home bound there), root's own, so nothing is rewritten; a start
# that leaves the image's HOME (a one-shot stage 0 run) has the passwd entry
# moved to it, so ssh and git agree with HOME.
#
# In a privileged container (CAP_SYS_ADMIN in this root shell's effective set) it first starts the engine gate,
# engine-gate.mjs, as root in its own session: Kiri's engine and the launcher that supervises it run as root. The
# gate's socket /run/polyforge/engine.sock is root's (0600): every process of the host reaches it, a step agent
# included (engine-gate.mjs says what it runs). Not privileged, or started without PF_STATION_USER (the image's own
# user), there is no gate and the engine stays off.
# shellcheck disable=SC2016 # The awk programs are single-quoted on purpose.
set -euo pipefail
if [[ $(id -u) != 0 || -z ${PF_STATION_USER-} ]]; then exec "$@"; fi

die() { printf 'enter-station: %s\n' "$1" >&2; exit 1; }
[[ $PF_STATION_USER == 0:0 ]] || die "the host runs as root only: PF_STATION_USER must be 0:0, not '$PF_STATION_USER'"
[[ $HOME == /* ]] || die 'HOME must be an absolute path'

# start_gate: the engine gate, when this root shell may mount (a privileged container); its log lines go to the
# container log. A gate that cannot start leaves the engine off, never the host.
start_gate() {
  local caps
  caps=$(awk '$1 == "CapEff:" { print $2 }' /proc/self/status)
  [[ $caps =~ ^[0-9a-f]{1,16}$ ]] && (((16#$caps >> 21) & 1)) || return 0
  setsid -f /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/engine-gate.mjs \
    --state "${PF_STATION_STATE:-/var/lib/polyforge/station}" --owner 0:0 < /dev/null || true
}

if [[ $(getent passwd 0 | cut -d: -f6) != "$HOME" ]]; then
  if ! { awk -F: -v OFS=: -v home="$HOME" '$3 == 0 && !done { $6 = home; done = 1 } { print }' /etc/passwd > /etc/passwd.pf-new &&
      chmod 0644 /etc/passwd.pf-new && mv -f -- /etc/passwd.pf-new /etc/passwd; }; then
    die 'cannot rewrite /etc/passwd'
  fi
fi
start_gate
exec "$@"
