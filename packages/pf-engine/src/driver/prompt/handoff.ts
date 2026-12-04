// handoff.ts — Go: internal/polyforge/driver/handoff.go, the parts lane D2b took over (polyforge#286 dev.29 D2b):
// ledgerHandoff (:176-195) — the dispatch's accepted hand-off read off the call ledger, which the adapter's run
// collects and the driver loop (D2c) re-reads — and renderStepOrderLines (:440-467), the one rendering of a lane's
// step order the dispatch header (part 1 of the prompt) and the hand-off document's opening (D2d) share. The rest
// of handoff.go (stepOrderLines, the hand-off routing, the opening) is D2d's.

import type { driver } from '../../seams/index.ts';
import type { Labels } from '../../stepcall/index.ts';

/**
 * Go: ledgerHandoff — the dispatch (step, spawn)'s accepted hand-off on the capsule's call ledger as the result
 * the driver settles: wiID, stepID, spawnN, handoff, handoffCall and submittedAt (the ledger line's stamp) set,
 * outcome still Go's zero "" (the routing shapes it). null when the dispatch has not handed off, or the ledger
 * cannot be read.
 */
export async function ledgerHandoff(capsuleDir: string, wi: string, step: string, spawn: number): Promise<driver.StepResult | null> {
  void capsuleDir, wi, step, spawn;
  throw new Error('unimplemented: ledgerHandoff');
}

/**
 * Go: renderStepOrderLines — the lines as the numbered list the opening and the dispatch header carry, in the
 * labels' language: "<n>. `<id>`" plus the notes (gate, its rewind target, waivable; skipped or the last step).
 */
export function renderStepOrderLines(lines: readonly driver.StepOrderLine[] | null | undefined, l: Labels): string {
  void lines, l;
  throw new Error('unimplemented: renderStepOrderLines');
}
