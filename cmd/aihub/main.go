package main

import (
	"os"

	"github.com/silgrid/polyforge/internal/aihub"
)

func main() {
	os.Exit(aihub.Main(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
