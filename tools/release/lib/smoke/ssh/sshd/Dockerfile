# Release-kit SSH e2e fixture only (not shipped): ss-lane-sshd:286, Ubuntu 24.04 with an OpenSSH server that accepts
# root by password or key. Reconstructed from the image's build history (no Dockerfile for it existed); the release
# kit checks the image for existence only (SSHD_IMAGE in lib/common.sh, lib/steps/preflight.sh), never by ID, and
# ../dind/Dockerfile builds on it. .polyforge/environment.json declares it, so 重建环境 builds it:
#
#   docker build -t ss-lane-sshd:286 tools/release/lib/smoke/ssh/sshd
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server curl ca-certificates && \
    rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd && \
    printf 'PermitRootLogin yes\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\n' > /etc/ssh/sshd_config.d/test.conf
CMD ["/usr/sbin/sshd", "-D", "-e"]
