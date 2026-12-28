//go:build android

package tsbridge

import "tailscale.com/net/netmon"

// setDefaultRouteInterface: Go cannot read the routing table on Android, so netmon takes the interface from here.
func setDefaultRouteInterface(iface string) {
	lastDefaultRoute.Store(iface)
	netmon.UpdateLastKnownDefaultRouteInterface(iface)
}
