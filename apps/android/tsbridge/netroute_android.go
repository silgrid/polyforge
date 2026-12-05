//go:build android

package tsbridge

import "tailscale.com/net/netmon"

// setDefaultRouteInterface hands Android's default route interface to netmon (Go cannot read the routing table there).
func setDefaultRouteInterface(iface string) {
	lastDefaultRoute.Store(iface)
	netmon.UpdateLastKnownDefaultRouteInterface(iface)
}
