# host-smoke's throwaway host: Ubuntu with systemd as PID 1 and sshd, run privileged and only for the release's smoke.
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus libpam-systemd \
      openssh-server sudo python3 curl ca-certificates iproute2 procps git sqlite3 \
 && rm -rf /var/lib/apt/lists/* \
 && systemctl enable ssh
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
