// handoff.ts — Go: internal/polyforge/driver/handoff.go, the parts lane D2b took over (polyforge#286 dev.29 D2b):
// ledgerHandoff (:176-195) — the dispatch's accepted hand-off read off the call ledger, which the adapter's run
// collects and the driver loop (D2c) re-reads — and renderStepOrderLines (:440-467), the one rendering of a lane's
// step order the dispatch header (part 1 of the prompt) and the hand-off document's opening (D2d) share. The rest
// of handoff.go (stepOrderLines, the hand-off routing, the opening) is D2d's.

import { parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import type { driver } from '../../seams/index.ts';
import { handoffOf, read, sprintf, type Labels } from '../../stepcall/index.ts';
import type { Outcome } from '../state/index.ts';

/**
 * Go: ledgerHandoff — the dispatch (step, spawn)'s accepted hand-off on the capsule's call ledger as the result
 * the driver settles: wiID, stepID, spawnN, handoff, handoffCall and submittedAt (the ledger line's stamp) set,
 * outcome still Go's zero "" (the routing shapes it). null when the dispatch has not handed off, or the ledger
 * cannot be read.
 */
export async function ledgerHandoff(capsuleDir: string, wi: string, step: string, spawn: number): Promise<driver.StepResult | null> {
  if (capsuleDir === '' || spawn <= 0) return null;
  let lines;
  try {
    lines = await read(capsuleDir);
  } catch {
    return null;
  }
  const l = handoffOf(lines, step, spawn);
  if (l === null) return null;
  const at = parseRFC3339Nano(l.at);
  return {
    wiID: wi,
    stepID: step,
    spawnN: spawn,
    // Go's zero Outcome: the routing (D2d's handoffShape) decides it
    outcome: '' as Outcome,
    output: null,
    blocker: null,
    intent: null,
    submittedAt: at === null ? null : new Date(Number(at / 1_000_000n)),
    handoff: l.handoff ?? null,
    handoffCall: Number(l.call ?? 0),
  };
}

/**
 * Go: renderStepOrderLines — the lines as the numbered list the opening and the dispatch header carry, in the
 * labels' language: "<n>. `<id>`" plus the notes (gate, its rewind target, waivable; skipped or the last step).
 */
export function renderStepOrderLines(lines: readonly driver.StepOrderLine[] | null | undefined, l: Labels): string {
  let b = '';
  (lines ?? []).forEach((s, i) => {
    b += `${i + 1}. \`${s.id}\``;
    const notes: string[] = [];
    if (s.gate) {
      let note = 'gate';
      if (s.onFail !== '') note += sprintf(l.gateRewindsTo, s.onFail);
      if (s.waivable) note += l.waivable;
      notes.push(note);
    }
    if (s.skipped) notes.push(l.skipped);
    else if (s.last) notes.push(l.lastStep);
    if (notes.length > 0) b += sprintf(l.noteList, notes.join(l.noteSep));
    b += '\n';
  });
  return b;
}
