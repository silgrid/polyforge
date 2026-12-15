//go:build android || ios

package tsbridge

import "tailscale.com/net/netmon"

// registerInterfacesFromHost hands netmon the Host's interface list: Android 11+ blocks the netlink dump Go's
// net.Interfaces uses, and iOS's diagnostics rely on the same registration.
func registerInterfacesFromHost() {
	netmon.RegisterInterfaceGetter(interfacesFromHost)
}
