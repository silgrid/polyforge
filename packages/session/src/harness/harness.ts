import { harnessFacts, type CandidateHarness } from '@polyforge/contract';
import { Pi, type Candidate } from '@polyforge/contract/host';

/** An absent harness ("") is pi. */
export function of(name: string | undefined | null): string {
  return name ? name : Pi;
}

/** null: no effort given, or a harness outside the set. */
export function effortArgs(c: Candidate): string[] | null {
  if (c.effort === '') return null;
  const flag = harnessFacts[c.harness as CandidateHarness]?.effortFlag;
  return flag ? [flag, c.effort] : null;
}
