// Package version carries the AIHub binary's build-injected version (the Makefile's
// GO_LDFLAGS); a plain `go build` reports "dev".
package version

var Version = "dev"

// Commit is the source commit of a development-channel build, empty on a release
// build, whose tag names it. It is never part of the version string, which must
// compare by SemVer.
var Commit = ""
