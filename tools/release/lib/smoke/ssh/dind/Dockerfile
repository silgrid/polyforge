# Release-kit SSH e2e fixture only (not shipped; from dev.22's ssh-e2e/dind): the SS lane's Ubuntu 24.04 + OpenSSH server (root login by password or
# key) with Docker Engine and the Compose v2 plugin from Ubuntu's archive, run privileged. No systemd: the entry script
# starts dockerd itself, then sshd in the foreground.
FROM ss-lane-sshd:286
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      docker.io docker-compose-v2 iproute2 diffutils && rm -rf /var/lib/apt/lists/*
COPY entry.sh /usr/local/sbin/entry.sh
VOLUME /var/lib/docker
CMD ["/usr/local/sbin/entry.sh"]
