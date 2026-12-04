// landing.ts — Go: internal/polyforge/driver/landing.go:109 leaseInterval, the part the lease_reentry transition
// needs (polyforge#286 dev.29 D2a; interface.md §2). The lease holding itself is D2d's.

import type { DriverCore } from './core.ts';

/** Go: (*Driver).leaseInterval — the lane's landing interval as step indexes [enter, exit] (null = none). */
export function leaseInterval(d: DriverCore): [enter: number, exit: number] | null {
  const iv = d.workflow.lockInterval;
  if (iv === null) return null;
  const enter = d.workflow.indexOf(iv.enter);
  const exit = d.workflow.indexOf(iv.exit);
  if (enter === null || exit === null || enter > exit) return null;
  return [enter, exit];
}
