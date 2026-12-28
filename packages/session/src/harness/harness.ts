import { harnessFacts, type CandidateHarness } from '@polyforge/contract';
import { Pi, type Candidate } from '@polyforge/contract/host';

export function of(name: string | undefined | null): string {
  return name ? name : Pi;
}

export function effortArgs(c: Candidate): string[] | null {
  if (c.effort === '') return null;
  const flag = harnessFacts[c.harness as CandidateHarness]?.effortFlag;
  return flag ? [flag, c.effort] : null;
}
