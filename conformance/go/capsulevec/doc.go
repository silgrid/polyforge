// Package capsulevec pins internal/common/capsule's on-disk formats for the
// TS port (polyforge#286 dev.29 B3, plan-arch §4.1 "capsule 链 逐字节兼容"):
// for each capsule record type, what json.Unmarshal accepts and what
// json.Marshal / MarshalIndent write back; asks.jsonl as AppendAsk writes it
// and ReadAsks reads it (torn lines, the scanner's line bound), the ask
// queries (OpenAsk, Undelivered, CurrentDispatch, AwaitingSince); the step
// overlay record as WriteStepOverrides writes it and ReadStepOverrides reads
// it; the spawn journal's reader; SubagentDir.
//
// conformance/tables/capsule-vectors.json is written by
// `PF_WRITE_B3_VECTORS=1 go test ./conformance/go/capsulevec` and pinned by
// the same test without the switch; packages/pf-core's test/capsule.test.ts
// replays every vector through the TS port. The bytes being identical both
// ways is what lets a capsule written by one implementation resume under the
// other (plan-test G4). capsule stays with AIHub, so the package survives
// the Go engine's deletion.
package capsulevec
