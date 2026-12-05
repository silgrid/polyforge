# The migration e2e's machine with its own Docker (migx/run.sh): Ubuntu 24.04, dockerd and sshd, run --privileged.
# /var/lib/docker is not declared a volume: run.sh mounts a named volume there (never an anonymous one).
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends docker.io openssh-server openssh-client ca-certificates iptables procps iproute2 util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && sed -i -e 's/^#\?PermitRootLogin .*/PermitRootLogin yes/' -e 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config \
 && ssh-keygen -A
COPY dind-entry.sh /usr/local/bin/dind-entry.sh
EXPOSE 22
CMD ["/bin/sh", "/usr/local/bin/dind-entry.sh"]
