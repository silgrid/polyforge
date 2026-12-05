// result.ts — Go: internal/polyforge/driver/result.go and intent.go:30 (polyforge#286 dev.29 D2a). The result a
// dispatch delivers — its accepted `pf step handoff`, read off the capsule's call ledger (D2d) — as the shape
// the transitions route: the outcome, the gate's fail verdict, the blocker of a blocked hand-off and the intent
// of a hand-off citing the owner. The StepResult and StepIntent types are K0's seams (they cross to the spawn
// adapter); the outcome vocabulary is this lane's.

import type { driver } from '../../seams/index.ts';

/** Outcome is the routed outcome of a hand-off (result.go:18, intent.go:30). */
export type Outcome = 'completed' | 'gate_failed' | 'incomplete' | 'intent';
export const OutcomeCompleted: Outcome = 'completed';
export const OutcomeGateFailed: Outcome = 'gate_failed';
export const OutcomeIncomplete: Outcome = 'incomplete';
/** the routed outcome of a cancel or rewind hand-off citing the owner (cancel, retry or rewind; no verdict) */
export const OutcomeIntent: Outcome = 'intent';

/** The step result the transitions route (K0 seams; Go: result.go:30). */
export type StepResult = driver.StepResult;
/** The owner's move a hand-off citing the owner carries (K0 seams; Go: intent.go:45). */
export type StepIntent = driver.StepIntent;
