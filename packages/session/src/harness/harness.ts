// harness.ts — Go: internal/common/harness/harness.go (polyforge#286 dev.29 D2b): the closed harness set's
// normalization and a candidate's effort argv.

import { Claude, Pi, type Candidate } from '@polyforge/contract/host';

/** Go: Of — an absent harness ("") is pi (spawn-journal lines that predate the harness field). */
export function of(name: string | undefined | null): string {
  return name ? name : Pi;
}

/**
 * Go: Candidate.EffortArgs — the argv that hands the effort to the candidate's harness: pi `--thinking <level>`,
 * claude `--effort <level>`; null when no effort was given (or for a harness outside the set).
 */
export function effortArgs(c: Candidate): string[] | null {
  if (c.effort === '') return null;
  switch (c.harness) {
    case Claude:
      return ['--effort', c.effort];
    case Pi:
      return ['--thinking', c.effort];
  }
  return null;
}
