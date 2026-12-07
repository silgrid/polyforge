#!/bin/bash
# Measures the page's connection on the simulated mobile path (net.sh), by hand: needs root, Chromium from Playwright,
# and the repository's npm ci. Each scenario runs in a fresh browser against the conn-host fixture (test/conn-host-server.mjs)
# over HTTP/2 (TLS, as behind Caddy) and HTTP/1.1; results go to <out>/<proto>r<n>-<scenario>.json, and summary.mjs
# prints the medians. A scenario named stream-* runs drive-stream.mjs (a reply streaming through the failure) instead.
#   run.sh <out> [repeats]          (MOBILE_NET_PREFIX names the namespaces; SCENARIOS overrides the list)
set -euo pipefail
out=$(realpath -m "$1"); repeats=${2:-3}
here=$(cd "$(dirname "$0")" && pwd); client=$(cd "$here/../.." && pwd)
P=${MOBILE_NET_PREFIX:-pf-mobile-net}
scenarios=${SCENARIOS:-"base nat30 nat8 fade bh20 bh60 newip freeze"}
[ "$(id -u)" = 0 ] || { echo "run.sh: needs root (network namespaces)" >&2; exit 2; }
mkdir -p "$out"
"$here/net.sh" up
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; wait 2>/dev/null || true; "$here/net.sh" down; }
trap cleanup EXIT
serve() { # port h2
  (cd "$client" && exec ip netns exec "$P-srv" env -u NODE_ENV CONN_PORT="$1" CONN_H2="$2" CONN_HOST=10.77.2.2 CONN_LISTEN=0.0.0.0 CONN_NOMINIFY="${CONN_NOMINIFY:-}" \
    node --conditions=source --disable-warning=ExperimentalWarning test/conn-host-server.mjs) > "$out/host-$1.log" 2>&1 &
  pids+=($!)
}
serve 8443 1; serve 8080 0
for port in 8443 8080; do
  for _ in $(seq 120); do grep -q listening "$out/host-$port.log" 2>/dev/null && break; sleep 1; done
done
for r in $(seq "$repeats"); do
  for proto in h2 h1; do
    base=https://10.77.2.2:8443; [ "$proto" = h1 ] && base=http://10.77.2.2:8080
    for s in $scenarios; do
      driver=(drive.mjs "$s" "$base")
      [[ $s == stream-* ]] && driver=(drive-stream.mjs "$s" "$base" "$out")
      (cd "$client" && ip netns exec "$P-cli" env -u NODE_ENV MOBILE_NET_PREFIX="$P" timeout 600 node "$here/${driver[0]}" "${driver[@]:1}") \
        > "$out/${proto}r$r-$s.json" 2> "$out/${proto}r$r-$s.err" || echo "$proto r$r $s failed" >&2
    done
  done
done
