// Go: internal/polyforge/driver/supervision.go — the dispatch wait (result | exit | verdict, first one wins), the
// driver's own failure-text classification, the facts it sends the supervisor and the failure / backoff path
// (polyforge#286 dev.29 D2c). The death-cause table and the step_failed write are D2a's (driver/state); ExitedError
// and the final-look face are D2b's (driver/prompt).

import type { Fact } from '../../supervise/index.ts';
import type { DriverCore } from '../state/index.ts';

/**
 * Go: ErrDriverStalled — run()'s rejection when the supervisor's driver_stalled verdict reached the loop: the
 * recovery engine relaunches the driver. Compare by identity.
 */
export const ErrDriverStalled: Error = new Error('driver: stalled between steps (supervisor verdict); relaunching');

/** Go: EvWaitCall — one wait call of a dispatch (news only: no rule reads it, nothing is killed for it). */
export const EvWaitCall = 'wait_call';

/** Go: ClassifiedBy* — which rule judged a failure's text (polyforge#51), recorded on the failure. */
export const ClassifiedByBuiltin = 'builtin';
export const ClassifiedByAdded = 'added';
export const ClassifiedByFallback = 'fallback';

/** Go: fact — sends one driver fact over the link (nothing without one). */
export function fact(d: DriverCore, f: Fact): void {
  void d, f;
  throw new Error('unimplemented: fact');
}

/** Go: takeUnbooked — returns and clears the step's pending wall time (ms). */
export function takeUnbooked(d: DriverCore, stepID: string): number {
  void d, stepID;
  throw new Error('unimplemented: takeUnbooked');
}
