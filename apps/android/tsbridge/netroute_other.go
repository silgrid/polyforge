//go:build !android

package tsbridge

// setDefaultRouteInterface only records the value off Android (tests; netmon reads the routing table itself there).
func setDefaultRouteInterface(iface string) { lastDefaultRoute.Store(iface) }
