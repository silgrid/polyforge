// protocol.ts — @polyforge/pf-core/contract's `protocol`: the generated wire types (gen/protocol.ts) plus the
// common/protocol string constants the runtime and the observer speak (polyforge#286 dev.29 CDEDUP: one copy for
// D1d's runtime/core and D3d's observe). Go: internal/common/protocol/protocol.go:61-106. Pinned against Go by
// conformance/tables/cdedup-protocol-consts.json (frozen from conformance/go/cdedupxval, deleted with the Go pf;
// test/contract-protocol-consts.test.ts).

export * from './gen/protocol.ts';

/** RTMsgKind (protocol.go:61-63): the Runtime→Observe lifecycle kinds. */
export const RTStarted = 'wi_started';
export const RTRecovered = 'wi_recovered';
export const RTFinished = 'wi_finished';
/** OBMsgKind (protocol.go:69,74): the Observe→Runtime kinds. */
export const OBNeedsRecovery = 'wi_needs_recovery';
export const OBSuperseded = 'wi_superseded';
/** The recovery causes WINeedsRecovery carries (protocol.go:84,88). */
export const RecoverDeath = 'agent_death';
export const RecoverDriverStalled = 'driver_stalled';
/** The terminal close verdicts (protocol.go:93-95). */
export const FinishWrapped = 'wrapped';
export const FinishFailed = 'failed';
export const FinishBlocked = 'blocked';
/** The non-terminal observe releases (protocol.go:105-106). */
export const FinishPaused = 'paused';
export const FinishSuperseded = 'superseded';
