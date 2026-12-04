package tsbridge

import (
	"encoding/json"
	"net"
	"net/netip"
	"strings"

	"tailscale.com/net/netmon"
)

type ifaceJSON struct {
	Name         string `json:"name"`
	Index        int    `json:"index"`
	MTU          int    `json:"mtu"`
	Up           bool   `json:"up"`
	Loopback     bool   `json:"loopback"`
	PointToPoint bool   `json:"pointToPoint"`
	Multicast    bool   `json:"multicast"`
	Addrs        []struct {
		IP        string `json:"ip"`
		PrefixLen int    `json:"prefixLen"`
	} `json:"addrs"`
}

// interfacesFromHost is registered with netmon: Android 11+ blocks the netlink dump Go's net.Interfaces uses.
func interfacesFromHost() ([]netmon.Interface, error) {
	h := currentHost()
	if h == nil {
		return nil, nil
	}
	return parseInterfaces(h.InterfacesJSON())
}

func parseInterfaces(s string) ([]netmon.Interface, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	var in []ifaceJSON
	if err := json.Unmarshal([]byte(s), &in); err != nil {
		return nil, err
	}
	out := make([]netmon.Interface, 0, len(in))
	for _, it := range in {
		if it.Name == "" {
			continue
		}
		ni := &net.Interface{Name: it.Name, Index: it.Index, MTU: it.MTU}
		if it.Up {
			ni.Flags |= net.FlagUp | net.FlagRunning
		}
		if it.Loopback {
			ni.Flags |= net.FlagLoopback
		}
		if it.PointToPoint {
			ni.Flags |= net.FlagPointToPoint
		}
		if it.Multicast {
			ni.Flags |= net.FlagMulticast | net.FlagBroadcast
		}
		addrs := []net.Addr{}
		for _, a := range it.Addrs {
			ip, err := netip.ParseAddr(a.IP)
			if err != nil {
				continue
			}
			bits := 32
			if ip.Is6() {
				bits = 128
			}
			if a.PrefixLen < 0 || a.PrefixLen > bits {
				continue
			}
			addrs = append(addrs, &net.IPNet{IP: net.IP(ip.Unmap().AsSlice()), Mask: net.CIDRMask(a.PrefixLen, bits)})
		}
		out = append(out, netmon.Interface{Interface: ni, AltAddrs: addrs})
	}
	return out, nil
}
