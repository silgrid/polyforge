package tsbridge

import (
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func TestPeerPathsSaysDirectRelayOrDERPWithoutAddresses(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	st := &ipnstate.Status{Peer: map[key.NodePublic]*ipnstate.PeerStatus{
		key.NewNode().Public(): {DNSName: "host-a.example.ts.net.", CurAddr: "203.0.113.7:41641", Relay: "fra", Online: true, Active: true,
			LastHandshake: now.Add(-12 * time.Second), RxBytes: 10, TxBytes: 20},
		key.NewNode().Public(): {DNSName: "host-b.example.ts.net.", Relay: "sin", Online: true, TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.9")}},
		key.NewNode().Public(): {DNSName: "host-c.example.ts.net.", PeerRelay: "198.51.100.2:7777:4", Online: false},
	}}
	rows := peerPaths(st, []string{"host-a.example.ts.net:443", "100.64.0.9:8443", "HOST-C.example.ts.net", "gone.example.ts.net", " "}, now)
	got := map[string]map[string]any{}
	for _, row := range rows {
		got[row["host"].(string)] = row
	}
	if len(rows) != 4 {
		t.Fatalf("rows: %d, want 4 (a blank target is skipped): %v", len(rows), rows)
	}
	want := map[string]string{"host-a.example.ts.net": "direct", "100.64.0.9": "derp", "host-c.example.ts.net": "peer-relay"}
	for host, path := range want {
		if got[host]["path"] != path {
			t.Errorf("%s: path %v, want %s", host, got[host]["path"], path)
		}
	}
	if got["host-a.example.ts.net"]["lastHandshakeAgoSec"] != int64(12) || got["100.64.0.9"]["lastHandshakeAgoSec"] != nil {
		t.Errorf("handshake ages: %v, %v", got["host-a.example.ts.net"]["lastHandshakeAgoSec"], got["100.64.0.9"]["lastHandshakeAgoSec"])
	}
	if got["gone.example.ts.net"]["found"] != false {
		t.Errorf("an unknown host is not found: %v", got["gone.example.ts.net"])
	}
	b, _ := json.Marshal(rows)
	for _, address := range []string{"203.0.113.7", "198.51.100.2"} {
		if strings.Contains(string(b), address) {
			t.Errorf("the copy names a peer address %s: %s", address, b)
		}
	}
}
