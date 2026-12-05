// failover.ts — the one rule a step and a task walk their model candidate list by (owner ruling 2026-12-05,
// polyforge#286 dev.30 G9FIX; it replaces polyforge#210's "a transient failure retries the same model, never
// switches"). G9 showed the two lanes disagreeing on one outage: an analysis task switched models at the first 503
// while the build step waited 43 minutes on the dead one.
//
//   - a model-class death or a stuck verdict: the next candidate now; none left → spent (the caller's own end: a
//     step blocks, a task fails);
//   - a transient death (a rate limit, an upstream transient): the same candidate after the transient backoff, until
//     the TransientSwitchStreak-th in a row on that candidate, which moves to the next candidate now; on the last
//     candidate the same candidate keeps backing off — a transient outage is expected to end, so it never spends
//     the list.
//
// The classification of a failure (which class a death is) stays the driver's one classifier
// (driver/loop/supervision.ts classifyWaitFailureWith, with the Host's added patterns); the backoff's length is
// the caller's (the step's transientBackoff ladder, read back from its ledger after a crash).

/** The transient deaths in a row on one candidate that move the walk to the next candidate (no config key). */
export const TransientSwitchStreak = 3;

/** The two failure classes the walk distinguishes; every other class is the caller's own business. */
export type FailoverClass = 'model' | 'transient';

/** What one failed attempt asks of the candidate walk. */
export type Failover = { kind: 'same' } | { kind: 'next' } | { kind: 'spent' };

/**
 * failover: the walk's answer for one death of cls. streak is the transient deaths in a row on the current
 * candidate BEFORE this one; hasNext whether a candidate follows the current one.
 */
export function failover(cls: FailoverClass, streak: number, hasNext: boolean): Failover {
  if (cls === 'model') return hasNext ? { kind: 'next' } : { kind: 'spent' };
  if (streak + 1 >= TransientSwitchStreak && hasNext) return { kind: 'next' };
  return { kind: 'same' };
}
