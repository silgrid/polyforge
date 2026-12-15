// tsnode is the desktop client's embedded Tailscale node: a small Go program that reuses the Android bridge's
// tsnet core (apps/android/tsbridge) and talks a line-per-JSON-object protocol with the Electron main process over
// stdin/stdout (start, login, logout, close, targets, node, probe requests; "state" and "proxy" events). stdout
// carries only the protocol, every log line goes to stderr with the "tsnode: " prefix.
package main

import (
	"bufio"
	"io"
	"os"
	"os/signal"
	"syscall"

	"polyforge.dev/android/tsbridge"
)

func main() {
	p := newProto(os.Stdout)
	// the host process closes tsnode with SIGTERM or by closing stdin
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM)
	go func() {
		<-sig
		_ = tsbridge.Close()
		os.Exit(0)
	}()
	serve(p, os.Stdin)
	os.Exit(0)
}

// serve answers requests until stdin ends, then stops the node.
func serve(p *proto, in io.Reader) error {
	sc := bufio.NewScanner(in)
	for sc.Scan() {
		p.handleLine(sc.Bytes())
	}
	return tsbridge.Close()
}
