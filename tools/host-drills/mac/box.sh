#!/bin/bash
# In a drill container, as root: makes it the Mac, then runs the drill as its account. box.sh <drill> <old> <new>
set -euo pipefail
useradd -m -s /bin/bash mac; chmod 755 /home/mac
mkdir -p /run/rig/cov /run/rig/out; tr a-z A-Z < /proc/sys/kernel/random/uuid > /run/rig/boot; chown -R mac /run/rig
install -m 755 /rig/fake/ps /usr/bin/ps; install -m 755 /rig/fake/lsof /usr/bin/lsof; install -m 755 /rig/fake/lsof /usr/sbin/lsof; install -m 755 /rig/fake/sysctl /usr/sbin/sysctl
for f in hdiutil ditto open; do install -m 755 "/rig/fake/$f" "/usr/bin/$f"; done
rm -f /usr/bin/flock /usr/bin/setsid   # macOS has neither
echo 127.0.0.1 dl.polyforge.silgrid.ai >> /etc/hosts
echo /work/preload.so > /etc/ld.so.preload
exec runuser -u mac -- env -i HOME=/home/mac PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node /rig/drill.mjs "$@"
