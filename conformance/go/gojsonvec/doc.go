// Package gojsonvec pins encoding/json's output for the edge cases a
// byte-identical TS port of the Go pf's JSON must reproduce (polyforge#286
// dev.29 A0, plan-arch §4.1 "Go JSON 细节"): string escaping (HTML
// characters, control bytes, U+2028/U+2029, invalid UTF-8), float64 and
// float32 formatting, int64/uint64 extremes, time.Time as RFC 3339 with
// nanoseconds, map key order, RawMessage compaction, omitempty/omitzero per
// kind, embedded fields, Marshal vs MarshalIndent vs Encoder.
//
// conformance/tables/gojson-vectors.json is written by
// `PF_WRITE_GOJSON_VECTORS=1 go test ./conformance/go/gojsonvec` and pinned
// by the same test without the switch; packages/pf-core's
// test/gojson.test.ts replays every vector through the TS encoder. The
// package imports only the standard library, so it survives the dev.29
// deletion of the Go engine.
package gojsonvec
