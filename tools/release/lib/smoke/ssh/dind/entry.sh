#!/bin/sh
# cgroup v2 nesting as docker:dind's entrypoint does it: move this container's processes into a child cgroup and enable
# every controller for the children, so the inner dockerd can create its own (else runc refuses a "threaded" parent).
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control || :
fi
# dockerd in the background (its log in /var/log/dockerd.log), sshd in the foreground.
dockerd --log-level warn > /var/log/dockerd.log 2>&1 &
exec /usr/sbin/sshd -D -e
