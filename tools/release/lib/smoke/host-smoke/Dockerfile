# host-smoke's throwaway host: plain Ubuntu with sshd, run unprivileged and only for the release's smoke.
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      openssh-server python3 curl ca-certificates iproute2 procps git sqlite3 \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && ssh-keygen -A
CMD ["/usr/sbin/sshd", "-D"]
