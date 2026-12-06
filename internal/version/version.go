// Package version carries the build-injected version string of the AIHub
// binary, cmd/aihub (the shared server's image and a host Bundle's built-in
// AIHub, station/aihub/aihub).
//
// Un-injected (plain `go build`) builds report "dev". Release builds stamp
// the version at link time — see the Makefile's GO_LDFLAGS, `make release`
// and `make dev-build`:
//
//	go build -ldflags "-X github.com/silgrid/polyforge/internal/version.Version=<tag>" ./cmd/aihub
//
// `aihub --version` (on a host: `pf aihub --version`) prints it, and an
// `aihub snapshot` manifest records it. The same stamps carry Commit, the
// source commit a Bundle build was cut from (make dev-build, the release
// kit's pf step): empty on a release build (an exact tag).
package version

// Version is the version string of the build. It defaults to "dev" and is
// overwritten at link time by release builds (Makefile GO_LDFLAGS, git tag).
var Version = "dev"

// Commit is the source commit a development-channel build was cut from,
// stamped at link time beside Version (make dev-build). It is empty on a
// release build (the tag names the commit) and never part of the version
// string: a vX.Y.Z-dev.N or vX.Y.Z-rc.N version compares by SemVer
// everywhere, and the commit rides its own field.
var Commit = ""
