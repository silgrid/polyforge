// Package b2gocompat pins the Go standard-library answers the TS pf's
// pf-core gostd primitives must reproduce byte for byte (polyforge#286 dev.29
// B2): strconv.Atoi / ParseFloat / ParseBool, time.ParseDuration and
// Duration.String, regexp.Compile's error text and FindStringIndex,
// net/url.Parse with Hostname/Port, path/filepath (Unix), and the
// strings/strconv/unicode behaviour packages/pf-core/src/gostd/text.ts
// ports (Quote, TrimSpace, ToLower, IsSpace, IsPrint, UTF-8 decoding).
//
// conformance/tables/b2-gocompat-vectors.json is written by
// `PF_WRITE_B2_GOCOMPAT_VECTORS=1 GOWORK=off go test ./conformance/go/b2gocompat`
// and pinned by the same test without the switch; packages/pf-core's
// test/gostd-vectors.test.ts (the re2 vectors: test/config-go-compat.test.ts)
// replays every vector through the TS ports.
// The same run writes packages/pf-core/src/gostd/unicode-go.ts, the Go
// strconv.IsPrint and unicode.ToLower tables text.ts embeds, and pins it the
// same way.
// Strings that may hold invalid UTF-8 are written with each invalid byte as
// the lone surrogate escape \udcXX (byte 0xXX), the form text.ts's
// decodeGoString gives them. The package imports only the standard library.
package b2gocompat
