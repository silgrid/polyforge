// Command aihub is the AIHub server: the shared server's container entrypoint and,
// on a host, the built-in AIHub `pf aihub` hands its arguments to.
//
// Entry-point reach: a human operator, a container entrypoint or the Bundle
// runtime's transaction runs it; it holds no aihub client credential and gives a
// step agent no path to aihub.
package main

import (
	"os"

	"github.com/silgrid/polyforge/internal/aihub"
)

func main() {
	os.Exit(aihub.Main(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
