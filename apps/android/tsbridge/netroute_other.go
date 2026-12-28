//go:build !android

package tsbridge

// setDefaultRouteInterface only records the value: off Android netmon reads the routing table itself.
func setDefaultRouteInterface(iface string) { lastDefaultRoute.Store(iface) }
