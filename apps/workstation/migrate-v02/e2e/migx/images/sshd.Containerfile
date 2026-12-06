# The migration e2e's ordinary machine (migx/run.sh): Ubuntu 24.04 with sshd, the ssh client and git. Three parts play
# it: a source machine reached over SSH (root's password login on; git for the repositories its export packs), the old
# workstation container on a machine (any command), and a target host's container whose station runs from the files
# run.sh copies in (node, the service; git for the import's clones and 重建环境).
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server openssh-client ca-certificates git perl-base procps iproute2 \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && sed -i -e 's/^#\?PermitRootLogin .*/PermitRootLogin yes/' -e 's/^#\?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config \
 && ssh-keygen -A
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
