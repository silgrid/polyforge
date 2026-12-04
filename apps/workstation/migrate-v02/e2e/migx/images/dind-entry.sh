#!/bin/sh
# dockerd in the background (its log in /var/log/dockerd.log), sshd in the foreground.
dockerd --host=unix:///var/run/docker.sock > /var/log/dockerd.log 2>&1 &
exec /usr/sbin/sshd -D -e
