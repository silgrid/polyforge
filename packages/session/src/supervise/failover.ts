import { CauseRateLimited } from './contract.ts';

export const CauseUpstreamTransient = 'upstream_transient';

export function transientCause(cause: string | undefined): boolean {
  return cause === CauseRateLimited || cause === CauseUpstreamTransient;
}

export const TransientBackoffBase = 1_000;
export const TransientBackoffMax = 3 * 60_000;

export function transientBackoff(streak: number): number {
  let d = TransientBackoffBase;
  for (let i = 0; i < streak && d < TransientBackoffMax; i++) d *= 2;
  return Math.min(d, TransientBackoffMax);
}

export const TransientSwitchStreak = 3;

export type FailoverClass = 'model' | 'transient';

export type Failover = { kind: 'same' } | { kind: 'next' } | { kind: 'spent' };

export function failover(cls: FailoverClass, streak: number, hasNext: boolean): Failover {
  if (cls === 'model') return hasNext ? { kind: 'next' } : { kind: 'spent' };
  if (streak + 1 >= TransientSwitchStreak && hasNext) return { kind: 'next' };
  return { kind: 'same' };
}
