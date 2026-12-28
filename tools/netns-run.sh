#!/bin/sh
# netns-run.sh CMD [ARG]... needs root; PF_NETNS=0 runs CMD directly.
# Docker starting containers changes the host's interfaces, and Chromium then fails loopback requests with
# ERR_NETWORK_CHANGED.
set -eu
[ "$#" -gt 0 ] || { echo 'usage: tools/netns-run.sh CMD [ARG]...' >&2; exit 2; }
[ "${PF_NETNS:-1}" != 0 ] || exec "$@"
exec unshare -n sh -c 'ip link set lo up && exec "$@"' netns-run "$@"
