#!/bin/bash
# A simulated mobile path for measuring the page's connection by hand (run.sh): phone (cli) -> carrier NAT (nat) -> host
# (srv), three network namespaces named $MOBILE_NET_PREFIX-cli/-nat/-srv (default pf-mobile-net). Needs root (ip netns,
# nft, sysctl inside the namespaces) and touches nothing on the machine's own network. Not part of any test run.
#   net.sh up | down
#   net.sh nat-timeout <seconds>      the NAT's idle timeout of an established TCP flow (a carrier NAT's idle mapping)
#   net.sh blackhole on|off            drop every forwarded packet (the radio gone, no RST)
#   net.sh fade <on_ms> <every_ms> <seconds>   bursty loss: drop all for on_ms every every_ms, for seconds
#   net.sh newip                       the phone moves to another network (Wi-Fi <-> cellular); old flows die silently
#   net.sh oldip                       back to the first network
set -euo pipefail
P=${MOBILE_NET_PREFIX:-pf-mobile-net}
C=$P-cli; N=$P-nat; S=$P-srv
[ "$(id -u)" = 0 ] || { echo "net.sh: needs root (network namespaces)" >&2; exit 2; }
inC() { ip netns exec $C "$@"; }; inN() { ip netns exec $N "$@"; }; inS() { ip netns exec $S "$@"; }
case "${1:-}" in
up)
  for ns in $C $N $S; do ip netns add $ns; ip netns exec $ns ip link set lo up; done
  ip link add nfx-c0 netns $C type veth peer name nfx-c1 netns $N
  ip link add nfx-s0 netns $S type veth peer name nfx-s1 netns $N
  inC ip addr add 10.77.1.2/24 dev nfx-c0; inC ip link set nfx-c0 up; inC ip route add default via 10.77.1.1
  inN ip addr add 10.77.1.1/24 dev nfx-c1; inN ip link set nfx-c1 up
  inN ip addr add 10.77.2.1/24 dev nfx-s1; inN ip link set nfx-s1 up
  inS ip addr add 10.77.2.2/24 dev nfx-s0; inS ip link set nfx-s0 up; inS ip route add default via 10.77.2.1
  inN sysctl -qw net.ipv4.ip_forward=1
  inN nft -f - <<'EOF'
table inet nfx {
  chain cpost {
    type nat hook postrouting priority 100; policy accept;
    oifname "nfx-s1" masquerade
  }
  # A carrier NAT drops what it has no mapping for, silently.
  chain cfwd {
    type filter hook forward priority 0; policy accept;
    ct state invalid drop
  }
  chain cin {
    type filter hook input priority 0; policy accept;
    iifname "nfx-s1" tcp flags & syn != syn ct state invalid,new drop
  }
  chain cgone {
    type filter hook forward priority -10; policy accept;
  }
}
EOF
  # Mid-flow packets after the mapping expired are not picked up again (a carrier NAT does not).
  inN sysctl -qw net.netfilter.nf_conntrack_tcp_loose=0
  inN sysctl -qw net.netfilter.nf_conntrack_tcp_timeout_established=432000
  ;;
down)
  for ns in $C $N $S; do ip netns del $ns 2>/dev/null || true; done ;;
nat-timeout) inN sysctl -qw net.netfilter.nf_conntrack_tcp_timeout_established="$2" ;;
blackhole)
  if [ "$2" = on ]; then inN nft add rule inet nfx cgone drop; else inN nft flush chain inet nfx cgone; fi ;;
fade)
  on=$2; every=$3; total=$4; end=$(( $(date +%s) + total ))
  while [ "$(date +%s)" -lt "$end" ]; do
    inN nft add rule inet nfx cgone drop
    sleep "$(awk "BEGIN{print $on/1000}")"
    inN nft flush chain inet nfx cgone
    sleep "$(awk "BEGIN{print ($every-$on)/1000}")"
  done ;;
newip)
  # Another network: another subnet, as a phone moving from Wi-Fi to 5G gets.
  inN ip addr add 10.77.3.1/24 dev nfx-c1 2>/dev/null || true
  inC ip addr add 10.77.3.3/24 dev nfx-c0; inC ip addr del 10.77.1.2/24 dev nfx-c0
  inC ip route replace default via 10.77.3.1 ;;
oldip)
  inC ip addr add 10.77.1.2/24 dev nfx-c0; inC ip addr del 10.77.3.3/24 dev nfx-c0
  inC ip route replace default via 10.77.1.1 ;;
*) echo "usage: $0 up|down|nat-timeout N|blackhole on|off|fade ON EVERY SECS|newip|oldip" >&2; exit 2 ;;
esac
