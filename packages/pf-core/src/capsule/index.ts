// @polyforge/pf-core capsule — the v1 execution capsule's on-disk contract
// (polyforge#286 dev.29 B3; Go: internal/common/capsule): layout constants,
// the record types with their Go type descriptors, asks.jsonl, the step
// overlay record, the spawn journal and the subagent directory. Bytes and
// readers are held to Go's by conformance/tables/capsule-vectors.json.

export * from './layout.ts';
export * from './asks.ts';
export * from './overrides.ts';
export * from './spawnjournal.ts';
export * from './subagents.ts';
export { formatRFC3339NanoUTC, parseRFC3339Nano } from './gotime.ts';
