// @polyforge/pf-engine/runtime/recover — the runtime's recovery and restart (polyforge#286 dev.29 D1e; Go:
// internal/polyforge/runtime recover.go and restart.go): the recovery engine (kill the old tree, commit the dirty
// capsule, relaunch a fresh driver derivation under the consecutive-failures ledger), the bounded-fail close, the
// close and recovery parks, and the station-start reconciliation of the persisted records (reap → verify →
// recover / finish / park / drop). It implements runtime/core's Lifecycle (recoverLifecycle, the factory E6
// passes as newRuntime's opts.lifecycle); runtime/core never imports this module.

export * from './recover.ts';
export * from './restart.ts';
export * from './lifecycle.ts';
