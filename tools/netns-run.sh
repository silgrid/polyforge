#!/bin/sh
# netns-run.sh CMD [ARG]...: run CMD in a new network namespace whose only interface is loopback (needs root, as the
# release kit's verify runs it: tools/release/lib/steps/verify.sh). Docker starting and stopping containers on a host
# changes its interfaces, and Chromium then fails requests in flight with ERR_NETWORK_CHANGED, loopback ones too;
# suites on fixed 127.0.0.1 ports meet no host listener there.
# PF_NETNS=0 runs CMD directly (a host without network namespaces). Suites that refuse to run beside a default route
# (apps/workstation/channel/test/run-tests.sh, apps/site/test/install-mac.test.sh) then exit 2.
set -eu
[ "$#" -gt 0 ] || { echo 'usage: tools/netns-run.sh CMD [ARG]...' >&2; exit 2; }
[ "${PF_NETNS:-1}" != 0 ] || exec "$@"
exec unshare -n sh -c 'ip link set lo up && exec "$@"' netns-run "$@"
