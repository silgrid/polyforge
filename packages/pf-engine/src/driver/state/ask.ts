// ask.ts — Go: internal/polyforge/driver/ask.go:139 parkedAskLocked, the part the state machine needs to tell a
// settled dispatch from an unsettled one (polyforge#286 dev.29 D2a; interface.md §2). The ask handling itself is
// D2d's.

import type { capsule } from '@polyforge/pf-core';
import type { DriverCore } from './core.ts';

/**
 * Go: parkedAskLocked — st (the current step) is parked on an open ask the last refresh read: the ask names its
 * step and dispatch.
 */
export function parkedAskLocked(d: DriverCore, st: capsule.Step): boolean {
  const p = d.parked;
  return p !== null && (p.step ?? '') === (d.exec.current_step ?? '') && BigInt(p.spawn ?? 0) === BigInt(st.dispatch ?? 0);
}
