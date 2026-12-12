package main

import (
	"fmt"
	"os"

	"github.com/silgrid/polyforge/internal/pty"
	"golang.org/x/sys/unix"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "--cwd-fd=3" {
		// The station lends its authorized directory; do not resolve its path again.
		err := unix.Fchdir(3)
		_ = unix.Close(3)
		if err != nil {
			fmt.Fprintln(os.Stderr, "pf-pty: terminal directory:", err)
			os.Exit(126)
		}
		args = args[1:]
	}
	os.Exit(pty.Run(args))
}
