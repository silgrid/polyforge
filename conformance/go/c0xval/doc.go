// Package c0xval pins the Go behaviours the TS pf CLI kernel reproduces
// (polyforge#286 dev.29 C0): the standard library's flag package as the pf
// CLI drives it — ContinueOnError sets, `-x`/`--x`/`-x=v`, the error and
// usage lines, PrintDefaults, ErrHelp — and cli.go's interleaved
// parseCommandArgs, plus strconv.Quote and time.Duration.String for the
// defaults PrintDefaults prints.
//
// conformance/tables/c0-flag-vectors.json is written by
// `PF_WRITE_C0_VECTORS=1 go test ./conformance/go/c0xval` and pinned by
// the same test without the switch; packages/pf-cli's
// test/kernel/flag.test.ts replays every vector through the TS FlagSet.
// The package imports only the standard library, so it survives the
// dev.29 deletion of the Go CLI.
package c0xval
