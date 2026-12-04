// known.ts — what the replay knows ahead about tests it cannot (fully) replay (polyforge#286 dev.29 CR).
// Every entry carries its reason; the report prints it. Filled from replaying the Go pf the recording came
// from (handoff: lanes/D29/CR/handoff.md): a run lands here only when its failure is the recording's gap
// (state it did not capture), never when the pf under test is wrong.

import type { TestFacts } from './replay.ts';

interface Known {
  /** The whole test cannot be replayed. */
  test?: string;
  /** Only these runs cannot (run number → reason); the rest still count. */
  runs?: Record<number, string>;
  /** Compare JSON lists as multisets. */
  multiset?: string;
}

export const KNOWN: Record<string, Known> = {};

/** The facts for one test. */
export function factsFor(name: string): TestFacts {
  const k = KNOWN[name];
  if (!k) return {};
  const facts: TestFacts = {};
  if (k.test) facts.unreplayable = k.test;
  if (k.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, r]) => [Number(n), r]));
  if (k.multiset) facts.multiset = true;
  return facts;
}
