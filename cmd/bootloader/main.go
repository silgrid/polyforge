// Command bootloader is stage 0 of the host's two-stage launcher, the one
// program of the host image's own (/opt/polyforge/bootstrap/bootloader;
// /usr/local/bin/pf links to it). internal/bootloader is all of it and says who
// reaches it.
package main

import (
	"os"

	"github.com/silgrid/polyforge/internal/bootloader"
)

func main() {
	os.Exit(bootloader.Main(os.Args))
}
