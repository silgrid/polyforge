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
  seam: 'package-variable seams set in-process (workstation image paths): no env or file equivalent',
  lock: 'the test process holds a flock (the Host lock) for the run: not reproducible from the recording',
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

function all(why: string): Known {
  return { test: why };
}

function runs(why: string, ...n: number[]): Known {
  return { runs: Object.fromEntries(n.map((i) => [i, why])) };
}

/** Tests and runs the rules do not cover, with why (grouped by their Go test file, cli/<group>_test.go). */
export const KNOWN: Record<string, Known> = {
  // components_version, verbs_components
  TestComponentsVerbRejectsSeedVersionMismatch: all(WHY.seam),
  TestComponentsVerbCancelAndStatus: all(WHY.seam),
  TestComponentsVerbCheckAnswersCurrentAndLatest: all(WHY.seam),
  TestComponentsVerbRollbackSwapsBackThroughTheFace: all(WHY.seam),
  TestComponentsVerbUpgradeThroughTheFace: all(WHY.seam),
  // verbs_task
  TestTaskListAndShowRender: runs(WHY.clock, 1),
  // w350_migrate_lock: runs 1-2 under the held lock, 3-4 after its release
  TestW350MigrateHoldsTheHostLock: runs(WHY.lock, 1, 2),
};

/** The verb and its first operand, past the global flags. */
function verbOf(argv: readonly string[]): [string, string] {
  let i = 0;
  while (i < argv.length && (argv[i] as string).startsWith('-')) i += ['--profile', '--server', '--config', '--socket'].includes(argv[i] as string) ? 2 : 1;
  return [argv[i] ?? '', argv[i + 1] ?? ''];
}

const CUT_VERBS: Record<string, string> = {
  profile: 'O1 (profile loses its CLI shell)',
  migrate: 'D6 (old-format migration)',
  components: '§1.5 (daemon/supervise/components/migrate deleted)',
  daemon: '§1.5 (daemon/supervise/components/migrate deleted)',
  supervise: '§1.5 (daemon/supervise/components/migrate deleted)',
};

/** The `pf cell` actions dev.29 deletes (O1, O-a); `cell list` is not among them. */
const CUT_CELL_ACTIONS: ReadonlySet<string> = new Set(['add', 'update', 'repair', 'rotate-key', 'remove', 'cleanup']);

/**
 * Runs of what dev.29 deletes (PFTS cut-list), not applicable to the TS pf: off for the Go pf, on for the TS
 * pf (run.ts --cut; replay.test.ts by default). Best effort — the T lane owns the allowed-difference list.
 */
export function cutFor(run: RunRec): Skip | undefined {
  const [verb, sub] = verbOf(run.argv);
  const cut = (what: string): Skip => ({ why: `not in the TS pf: cut-list ${what}`, exec: true });
  if (Object.hasOwn(CUT_VERBS, verb)) return cut(CUT_VERBS[verb] as string);
  // `pf cell list` stays read-only (dev.29 17a7c029: the v0.2 → v0.3 migration scripts read it); the other actions are gone
  if (verb === 'cell' && CUT_CELL_ACTIONS.has(sub)) return cut(`O1 (cell ${sub}: the workstation's settings add, change and remove Cells; only \`cell list\` stays)`);
  if (verb === 'help' && Object.hasOwn(CUT_VERBS, sub)) return cut(CUT_VERBS[sub] as string);
  if ((verb === 'help' && sub === '') || verb === '') return cut('§1.5 (the verb list loses the deleted verbs)');
  if (verb === 'config' && (sub === 'migrate' || sub === 'reload')) return cut('D6/M5 (config migrate, config reload)');
  // TS-SPLIT plan.md §9.1, adopted by the main session 12-04 (C4): only pi-web read or sent these
  if (verb === 'config' && sub === 'workspace') return cut('§9.1 K-2 (config workspace --cwd)');
  if (verb === 'config' && run.argv.includes('--expect-state')) return cut('§9.1 K-3 (config set/unset --expect-state)');
  if (verb === 'watch' && (sub === 'decisions' || sub === 'dismiss')) return cut('D1 (decision stream)');
  if (verb === 'watch' && run.argv.some((a) => a.startsWith('--demand'))) return cut('D4 (summarize, --demand)');
  if (verb === 'ops' && (sub === 'role' || sub === 'shutdown')) return cut('D3/R2 (ops role, ops shutdown)');
  if (verb === 'ops' && (sub === 'models' || sub === 'unclassified')) return cut('Y1/Y2 (ops models, ops unclassified: deferred)');
  if (verb === 'task' && sub === 'spawn') return cut('D10 (task spawn)');
  if (verb === 'msg' && (sub === 'analyze' || sub === 'prompt')) return cut('D2 (msg analyze/prompt)');
  if (verb === 'doctor') {
    if (run.argv.some((a) => a === '--harness' || a.startsWith('--prune-chat-state'))) return cut('D7 (doctor legacy rows: claude statusline, pi package, chat leftovers)');
    if (run.argv.some((a) => a.startsWith('--fix-harness-prompts'))) return cut('Y3 (prompt hygiene rows)');
    if (run.argv.some((a) => a.startsWith('--fix-install-layout'))) return cut('§2 (doctor_layout deleted with components/supervisor)');
  }
  return undefined;
}

/** The facts for one test; cut = also skip what the TS pf no longer has (cutFor). */
export function factsFor(name: string, cut = false): TestFacts {
  const facts: TestFacts = { skipRule: cut ? (run) => ruleFor(run) ?? cutFor(run) : ruleFor };
  const k = KNOWN[name];
  if (k?.test) facts.unreplayable = k.test;
  if (k?.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, why]) => [Number(n), { why, exec: true }]));
  return facts;
}
