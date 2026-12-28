//go:build !android

package tsbridge

func setDefaultRouteInterface(iface string) { lastDefaultRoute.Store(iface) }
