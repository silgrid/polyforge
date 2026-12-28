#!/bin/sh
# netns-run.sh CMD [ARG]...: run CMD in a network namespace with only loopback (needs root). Docker starting and stopping
# containers changes the host's interfaces, and Chromium then fails requests in flight with ERR_NETWORK_CHANGED, loopback ones
# too; and a suite on a fixed 127.0.0.1 port meets no host listener here.
# PF_NETNS=0 runs CMD directly. Suites that refuse to run beside a default route (apps/site/test/segfetch.test.sh,
# apps/site/test/install-mac.test.sh) then exit 2.
set -eu
[ "$#" -gt 0 ] || { echo 'usage: tools/netns-run.sh CMD [ARG]...' >&2; exit 2; }
[ "${PF_NETNS:-1}" != 0 ] || exec "$@"
exec unshare -n sh -c 'ip link set lo up && exec "$@"' netns-run "$@"
