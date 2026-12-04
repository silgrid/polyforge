// known.ts — what the replay knows ahead about runs it cannot replay (polyforge#286 dev.29 CR).
// Each entry names why: the recording (record_test.go) keeps argv, the env map runPf got, the config files
// under XDG_CONFIG_HOME/HOME and plain-path operands, and the exchanges with newFakeDaemon/cellFront — a run
// that also depended on anything else cannot be reproduced from it. Rules cover what the recording itself
// shows; the table names the rest, found by replaying the Go pf the recording came from
// (lanes/D29/CR/handoff.md). A run lands here for the recording's gap, never for the pf under test.

import type { RunRec } from './golden.ts';
import type { Skip, TestFacts } from './replay.ts';

/** Why a run cannot be replayed, by kind. */
export const WHY = {
  host: 'host-dependent: a full `pf doctor` report carries the host disk usage, the setup tools on PATH and other machine facts',
  dispatch: 'cmd/pf/main.go intercepts argv[0] daemon/aihub/supervise before cli.Run; the recording drove cli.Run in-process',
  utf8: 'argv is not valid UTF-8; the recording keeps U+FFFD in its place',
  atFile: 'an @file operand: its content is not in the recording (files keeps only operands that name a file by plain path)',
  lanes: 'test-built lane tree (workflow.yaml dirs, scenarios) and workspace .polyforge.yaml under a t.TempDir: not in the recording',
  workspace: 'test-built workspace tree (CLAUDE.md/AGENTS.md, scratch/, .polyforge/ entries) under a t.TempDir: not in the recording',
  diskState: 'test-built capsules, git repositories, clones and data dirs (doctor reads them): not in the recording',
  rawFake: 'a raw net.Listen fake (not newFakeDaemon/cellFront) answered the run: its exchanges are not in the recording',
  cwd: 'the run depends on its working directory (t.Chdir / the osGetwd seam): not in the recording',
  clock: 'the output is relative to the wall clock (an age or duration)',
  postState: 'the run writes a config file: the recording keeps the post-run copy, so the pre-run state is unknown',
  seam: 'package-variable seams set in-process (workstation image paths): no env or file equivalent',
  lock: 'the test process holds a flock (daemon.lock) for the run: not reproducible from the recording',
} as const;

/** Reasons the recording itself shows (no table entry needed). A skipped run still runs for the state it
 * leaves (a doctor --prune-* report the next run reads), except a server verb that would not return. */
export function ruleFor(run: RunRec): Skip | undefined {
  if (/disk watermark|setup tools/.test(run.stdout + run.stderr)) return { why: WHY.host, exec: true };
  const verb = run.argv[0];
  if (verb === 'daemon' || verb === 'aihub' || verb === 'supervise') return { why: WHY.dispatch, exec: false };
  if (run.argv.some((a) => a.includes('\uFFFD'))) return { why: WHY.utf8, exec: true };
  if (run.argv.some((a) => /^@(?:<tmp>|\/)/.test(a))) return { why: WHY.atFile, exec: true };
  return undefined;
}

interface Known {
  /** The whole test cannot be replayed. */
  test?: string;
  /** Only these runs cannot (run number → reason); the rest still count. */
  runs?: Record<number, string>;
}

/** Tests and runs the rules do not cover, with why. */
export const KNOWN: Record<string, Known> = {};

/** The facts for one test. */
export function factsFor(name: string): TestFacts {
  const facts: TestFacts = { skipRule: ruleFor };
  const k = KNOWN[name];
  if (k?.test) facts.unreplayable = k.test;
  if (k?.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, why]) => [Number(n), { why, exec: true }]));
  return facts;
}
