//go:build android || ios

package tsbridge

import "tailscale.com/net/netmon"

func registerInterfacesFromHost() {
	netmon.RegisterInterfaceGetter(interfacesFromHost)
}
