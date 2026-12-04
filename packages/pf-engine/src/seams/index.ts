// @polyforge/pf-engine/seams — the engine's cross-package types (polyforge#286 dev.29 K0 F3/F4), one namespace
// per Go package so the names read as Go's (driver.Config, runtime.RuntimeFacade, observe.Handle). Types only:
// nothing here runs. The spawn contract itself is @polyforge/pf-engine/spawn, the token registry
// @polyforge/pf-engine/token.
export * as driver from './driver.ts';
export * as runtime from './runtime.ts';
export * as observe from './observe.ts';
export * as token from './token.ts';
