// @polyforge/pf-engine/pendingwrites — the executor of a step round's
// pending hub writes (polyforge#286 dev.29 D3a; Go:
// internal/polyforge/pendingwrites). Frozen on merge (TS-SPLIT F9): see
// lanes/D29/D3a/interface.md.

export { execute, drop, wrapAttrs, ExecuteError, DropError } from './pendingwrites.ts';
export type { Sink, Outcome } from './pendingwrites.ts';
