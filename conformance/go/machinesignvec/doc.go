// Package machinesignvec is the machine signature's cross-language test
// vectors (polyforge#286 dev.29 B3): Go signs and TS checks, TS signs and Go
// checks.
//
//   - conformance/tables/machinesign-vectors.json is Go's side: for fixed
//     Ed25519 seeds and requests, internal/common/machinesign's canonical
//     string, signature and Verify/VerifyTimestamp verdicts, and a
//     NewReplayCache verdict sequence (the plan-pinned quota and TTL).
//     `PF_WRITE_B3_VECTORS=1 go test ./conformance/go/machinesignvec`
//     writes it, the same test without the switch pins it, and
//     packages/pf-core's test/machinesign.test.ts replays it through the TS
//     port.
//   - conformance/tables/machinesign-ts-vectors.json is TS's side: the TS
//     port's canonical strings and signatures over its own generated
//     requests (`node packages/pf-core/scripts/gen-b3-vectors.ts` writes it,
//     test/machinesign.test.ts pins it), which this package verifies with
//     Go's machinesign and crypto/ed25519.
//
// machinesign stays with AIHub (it verifies every machine-face request), so
// the package survives the Go engine's deletion.
package machinesignvec
