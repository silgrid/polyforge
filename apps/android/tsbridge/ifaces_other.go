//go:build !android && !ios

package tsbridge

// registerInterfacesFromHost does nothing off mobile: netmon reads the interface list from the OS itself there.
func registerInterfacesFromHost() {}
