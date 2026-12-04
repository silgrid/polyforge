// Command aihub is the AIHub server (polyforge#286 dev.29): the shared
// server's container entrypoint (deploy/Dockerfile) and, on a host, the
// built-in AIHub the Bundle ships as station/aihub/aihub, which `pf aihub`
// hands its arguments to unchanged. The flags and the local store
// subcommands — init, migrate, snapshot, restore — are internal/aihub's
// (Main); `aihub --version` prints the link-time stamped
// internal/version.Version and exits 0.
//
// Entry-point reach: the same as internal/aihub.Main — a human operator, a
// container entrypoint or the Bundle runtime's transaction runs it; it holds
// no aihub client credential and gives a step agent no path to aihub.
package main

import (
	"os"

	"github.com/silgrid/polyforge/internal/aihub"
)

func main() {
	os.Exit(aihub.Main(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
