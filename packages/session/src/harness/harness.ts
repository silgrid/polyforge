// harness.ts — the closed harness set's
// normalization and a candidate's effort argv.

import { harnessFacts, type CandidateHarness } from '@polyforge/contract';
import { Pi, type Candidate } from '@polyforge/contract/host';

/** Go: Of — an absent harness ("") is pi. */
export function of(name: string | undefined | null): string {
  return name ? name : Pi;
}

/**
 * Go: Candidate.EffortArgs — the argv that hands the effort to the candidate's harness: pi `--thinking <level>`,
 * claude `--effort <level>`; null when no effort was given (or for a harness outside the set).
 */
export function effortArgs(c: Candidate): string[] | null {
  if (c.effort === '') return null;
  const flag = harnessFacts[c.harness as CandidateHarness]?.effortFlag;
  return flag ? [flag, c.effort] : null;
}
