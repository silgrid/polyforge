package main

import (
	"os"

	"github.com/silgrid/polyforge/internal/pty"
)

func main() {
	os.Exit(pty.Run(os.Args[1:]))
}
