// Runs the replay cannot reproduce. The recording keeps argv, the environment, the working directory, the test's trees and
// the exchanges with every fake socket: a run that depended on anything else is listed here. An entry is a gap of the
// recording, never of the pf under test.

import type { RunRec } from './golden.ts';
import type { Skip, TestFacts } from './replay.ts';

export const WHY = {
  dispatch: 'cmd/pf/main.go intercepts argv[0] daemon/aihub/supervise before cli.Run; the recording drove cli.Run in-process',
  utf8: 'argv is not valid UTF-8; the recording keeps U+FFFD in its place',
  clock: 'the output is relative to the wall clock (an age or duration)',
} as const;

/** What the recording itself shows. A skipped run still runs for the state it leaves, except a server verb that would not return. */
export function ruleFor(run: RunRec): Skip | undefined {
  const verb = run.argv[0];
  if (verb === 'daemon' || verb === 'aihub' || verb === 'supervise') return { why: WHY.dispatch, exec: false };
  if (run.argv.some((a) => a.includes('\uFFFD'))) return { why: WHY.utf8, exec: true };
  return undefined;
}

interface Known {
  /** the whole test cannot be replayed */
  test?: string;
  /** run number → reason; the others still count */
  runs?: Record<number, string>;
}

function runs(why: string, ...n: number[]): Known {
  return { runs: Object.fromEntries(n.map((i) => [i, why])) };
}

/** By the group of the test (groups.json). */
export const KNOWN: Record<string, Known> = {
  // verbs_task
  TestTaskListAndShowRender: runs(WHY.clock, 1),
};

export function factsFor(name: string): TestFacts {
  const facts: TestFacts = { skipRule: ruleFor };
  const k = KNOWN[name];
  if (k?.test) facts.unreplayable = k.test;
  if (k?.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, why]) => [Number(n), { why, exec: true }]));
  return facts;
}
