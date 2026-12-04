// rules.ts — Go: internal/polyforge/supervise/rules.go (polyforge#286 dev.29 D3c).
//
// The supervisor's judging rules (v2-converge 2.3). Pure: a snapshot, a clock
// reading and the bounds in, at most one verdict out. When several rules fire
// at once the lowest-numbered one wins.

import type { StepDead } from './contract.ts';
import type { Snapshot } from './tracker.ts';

/** Rule 1's grace after an ended turn (error or ok) with no hand-off, ms. */
export const DefaultModelErrorGrace = 60_000;

/**
 * Go: Judge — applies the rules in priority order (0, 1, 1b, 2, 3, 4) and
 * answers the verdict of the first that fires; null = healthy (or not
 * judgeable: not begun, or its process already exited — the driver owns
 * exits). graceMs <= 0 takes DefaultModelErrorGrace.
 */
export function judge(s: Snapshot, now: Date, graceMs: number): StepDead | null {
  void s;
  void now;
  void graceMs;
  throw new Error('unimplemented: judge');
}

/**
 * Go: JudgeTask — the task lane's subset of the rules (polyforge#72): 0, 2, 3
 * only; rules 1/1b and 4 are step-only.
 */
export function judgeTask(s: Snapshot, now: Date): StepDead | null {
  void s;
  void now;
  throw new Error('unimplemented: judgeTask');
}
