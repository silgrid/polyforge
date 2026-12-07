package tsbridge

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"tailscale.com/ipn/ipnstate"
)

// PathsJSON says how the node reaches each host of csv (host names or tailnet IPs, comma-separated, a ":port" ignored):
// direct, through a peer relay or through DERP (its region), whether the peer is online, how long ago the last
// handshake was and the bytes each way. For 「复制诊断」: whether an address is in use, never the address; no key.
func PathsJSON(csv string) string {
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return "[]"
	}
	lc, err := s.LocalClient()
	if err != nil {
		return "[]"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	st, err := lc.Status(ctx)
	if err != nil {
		return "[]"
	}
	b, _ := json.Marshal(peerPaths(st, strings.Split(csv, ","), time.Now()))
	return string(b)
}

func peerPaths(st *ipnstate.Status, targets []string, now time.Time) []map[string]any {
	out := []map[string]any{}
	for _, target := range targets {
		host := targetHost(target)
		if host == "" {
			continue
		}
		row := map[string]any{"host": host, "found": false}
		if peer := findPeer(st, host); peer != nil {
			path := "none"
			switch {
			case peer.CurAddr != "":
				path = "direct"
			case peer.PeerRelay != "":
				path = "peer-relay"
			case peer.Relay != "":
				path = "derp"
			}
			row["found"] = true
			row["online"] = peer.Online
			row["active"] = peer.Active
			row["path"] = path
			row["derpRegion"] = peer.Relay
			row["rxBytes"] = peer.RxBytes
			row["txBytes"] = peer.TxBytes
			if peer.LastHandshake.IsZero() {
				row["lastHandshakeAgoSec"] = nil
			} else {
				row["lastHandshakeAgoSec"] = int64(now.Sub(peer.LastHandshake).Seconds())
			}
		}
		out = append(out, row)
	}
	return out
}

// targetHost is a target's host without its port or brackets.
func targetHost(target string) string {
	t := strings.TrimSpace(target)
	if strings.HasPrefix(t, "[") {
		if end := strings.Index(t, "]"); end > 0 {
			return t[1:end]
		}
	}
	if i := strings.LastIndex(t, ":"); i > 0 && strings.Count(t, ":") == 1 {
		t = t[:i]
	}
	return strings.ToLower(strings.TrimSuffix(t, "."))
}

func findPeer(st *ipnstate.Status, host string) *ipnstate.PeerStatus {
	if st == nil {
		return nil
	}
	for _, peer := range st.Peer {
		if peer == nil {
			continue
		}
		if strings.EqualFold(strings.TrimSuffix(peer.DNSName, "."), host) {
			return peer
		}
		for _, ip := range peer.TailscaleIPs {
			if ip.String() == host {
				return peer
			}
		}
	}
	return nil
}
