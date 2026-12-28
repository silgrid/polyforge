// The one rule a step and a task walk their model candidate list by. A transient failure retries the same model a bounded
// number of times before it switches, so an outage does not pin a dead model; on the last candidate it keeps backing off
// and never spends the list, since a transient outage is expected to end. Which class a death is stays with the driver's
// one classifier; the station hands a task's runner the same one.

import { CauseRateLimited } from './contract.ts';

/** the upstream's return was corrupted or the transport dropped mid-flight: transient, never counted */
export const CauseUpstreamTransient = 'upstream_transient';

export function transientCause(cause: string | undefined): boolean {
  return cause === CauseRateLimited || cause === CauseUpstreamTransient;
}

/** ms, doubling from the base to the max, with no retry-count bound */
export const TransientBackoffBase = 1_000;
export const TransientBackoffMax = 3 * 60_000;

/** The wait (ms) before the (streak+1)-th transient re-dispatch in a row on one candidate. */
export function transientBackoff(streak: number): number {
  let d = TransientBackoffBase;
  for (let i = 0; i < streak && d < TransientBackoffMax; i++) d *= 2;
  return Math.min(d, TransientBackoffMax);
}

/** The transient deaths in a row on one candidate that move the walk to the next one. */
export const TransientSwitchStreak = 3;

/** Every other class of failure is the caller's own business. */
export type FailoverClass = 'model' | 'transient';

/** `spent`: the caller's own end (a step blocks, a task fails). */
export type Failover = { kind: 'same' } | { kind: 'next' } | { kind: 'spent' };

/** `streak`: the transient deaths in a row on the current candidate before this one. */
export function failover(cls: FailoverClass, streak: number, hasNext: boolean): Failover {
  if (cls === 'model') return hasNext ? { kind: 'next' } : { kind: 'spent' };
  if (streak + 1 >= TransientSwitchStreak && hasNext) return { kind: 'next' };
  return { kind: 'same' };
}
