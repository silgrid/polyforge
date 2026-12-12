// known.ts — what the replay knows ahead about runs it cannot replay (polyforge#286 dev.29 CR, CREC).
// Each entry names why: the recording (record_test.go) keeps argv, the environment the run saw, its working
// directory, the trees the test built (t.TempDirs, registered /tmp dirs, the process home) and the exchanges
// with every fake socket — a run that also depended on anything else cannot be reproduced from it. Rules cover
// what the recording itself shows; the table names the rest, found by replaying the Go pf the recording came
// from (lanes/D29/CR/handoff.md, lanes/D29/CREC/handoff.md). A run lands here for the recording's gap, never
// for the pf under test.

import type { RunRec } from './golden.ts';
import type { Skip, TestFacts } from './replay.ts';

/** Why a run cannot be replayed, by kind. */
export const WHY = {
  host: 'host-dependent: a full `pf doctor` report carries the host disk usage, the setup tools on PATH and other machine facts',
  dispatch: 'cmd/pf/main.go intercepts argv[0] daemon/aihub/supervise before cli.Run; the recording drove cli.Run in-process',
  utf8: 'argv is not valid UTF-8; the recording keeps U+FFFD in its place',
  atFile: 'an @file operand: its content is not in a recording without a tree (files keeps only operands that name a file by plain path)',
  clock: 'the output is relative to the wall clock (an age or duration)',
} as const;

/** Reasons the recording itself shows (no table entry needed). A skipped run still runs for the state it
 * leaves (a doctor --prune-* report the next run reads), except a server verb that would not return. */
export function ruleFor(run: RunRec): Skip | undefined {
  if (/disk watermark|setup tools/.test(run.stdout + run.stderr)) return { why: WHY.host, exec: true };
  const verb = run.argv[0];
  if (verb === 'daemon' || verb === 'aihub' || verb === 'supervise') return { why: WHY.dispatch, exec: false };
  if (run.argv.some((a) => a.includes('\uFFFD'))) return { why: WHY.utf8, exec: true };
  if (run.tree === undefined && run.argv.some((a) => /^@(?:<tmp>|\/)/.test(a))) return { why: WHY.atFile, exec: true };
  return undefined;
}

interface Known {
  /** The whole test cannot be replayed. */
  test?: string;
  /** Only these runs cannot (run number → reason); the rest still count. */
  runs?: Record<number, string>;
}

function runs(why: string, ...n: number[]): Known {
  return { runs: Object.fromEntries(n.map((i) => [i, why])) };
}

/** Tests and runs the rules do not cover, with why (grouped by their Go test file, cli/<group>_test.go). */
export const KNOWN: Record<string, Known> = {
  // verbs_task
  TestTaskListAndShowRender: runs(WHY.clock, 1),
};

/** The facts for one test. */
export function factsFor(name: string): TestFacts {
  const facts: TestFacts = { skipRule: ruleFor };
  const k = KNOWN[name];
  if (k?.test) facts.unreplayable = k.test;
  if (k?.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, why]) => [Number(n), { why, exec: true }]));
  return facts;
}
