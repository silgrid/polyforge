export const adminDir = '/var/lib/polyforge/host-admin';
export const adminHelper = `${adminDir}/uninstall`;

// The same fixed text for every install account: sudo may run it, so it reads nothing but its one `apply` argument.
// It is idempotent; the sudoers grant goes first so an interrupted run still leaves the units for the next one to see.
export const adminUninstallScript = `#!/bin/sh
set -eu
[ "$*" = apply ] || { echo 'usage: uninstall apply' >&2; exit 2; }
rm -f /etc/sudoers.d/polyforge
for unit in polyforge-station.service polyforge-aihub.service polyforge-tailscale.service; do
  [ -e "/etc/systemd/system/$unit" ] || continue
  /usr/bin/systemctl stop "$unit"
  /usr/bin/systemctl disable "$unit"
  rm -f "/etc/systemd/system/$unit"
done
/usr/bin/systemctl daemon-reload
`;
