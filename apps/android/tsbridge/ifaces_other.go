//go:build !android && !ios

package tsbridge

// Off mobile netmon reads the interface list from the OS itself.
func registerInterfacesFromHost() {}
