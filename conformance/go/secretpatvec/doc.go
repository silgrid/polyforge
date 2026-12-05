// Package secretpatvec pins internal/common/secretpat's verdicts — Scan's
// first matching pattern and Mask's output — over a corpus of inputs a
// TS port must treat the same (polyforge#286 dev.29 B3): every pattern, its
// boundaries, and the places a JavaScript regular expression differs from
// Go's RE2 by default (ASCII \b and \s, (?i) folding of the Kelvin sign and
// the long s, Unicode spaces around the password flag).
//
// conformance/tables/secretpat-vectors.json is written by
// `PF_WRITE_B3_VECTORS=1 go test ./conformance/go/secretpatvec` and pinned
// by the same test without the switch; packages/pf-core's
// test/secretpat.test.ts replays every vector. secretpat stays with AIHub
// (its message write), so the package survives the Go engine's deletion.
package secretpatvec
