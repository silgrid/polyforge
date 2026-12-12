// Go: internal/polyforge/stepcall/ended.go (polyforge#286 dev.29 D3a).
//
// How a dispatch ended, read from the ledger alone — the facts the daemon's
// message wake (a parked step's kind) and the driver's resume shape need
// without reading execution.json's contract 3 records: whether the dispatch
// handed off, with which status, and whether the hub writes a `done`
// recorded are all made.

import type { GoInt } from '../../../execution/src/capsule/index.ts';
import { ExecDone, executions, handoffOf, pendingOps, stepHandoffs, type Line } from './ledger.ts';

/** The status the dispatch (step, spawn) handed off with, "" when the ledger records no accepted hand-off of it. */
export function endedWith(lines: readonly Line[], step: string, spawn: GoInt): string {
  const h = handoffOf(lines, step, spawn);
  return h ? h.handoff!.status : '';
}

/** The newest accepted hand-off of step, null when the step never handed off. */
export function lastHandoff(lines: readonly Line[], step: string): Line | null {
  const all = stepHandoffs(lines, step);
  return all.length === 0 ? null : { ...all[all.length - 1]! };
}

/**
 * Whether the step round (step, round) recorded a hub write the ledger does
 * not record made (an exec line `done`): a failed write, or a crash before
 * or between them. Writes belong to the step round, not to one dispatch
 * (owner ruling R8); a round with no pending writes, or whose writes were
 * dropped, has none unfinished.
 */
export function writesUnfinished(lines: readonly Line[], step: string, round: GoInt): boolean {
  const execs = executions(lines);
  for (const op of pendingOps(lines, step, round)) {
    const e = execs.get(op.id ?? '');
    if (!e || e.outcome !== ExecDone) return true;
  }
  return false;
}
