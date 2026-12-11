// suite.ts — replays the whole cli-unit recording (or a selection) and builds the report (polyforge#286
// dev.29 CR). Used by run.ts (the command line) and replay.test.ts (node --test).

import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGoldenDir, type GoldenTest } from './golden.ts';
import { hostPauseExpectation } from './host-pause-expectations.ts';
import { factsFor } from './known.ts';
import { replayTest, type ReplayOptions, type TestResult, type TestFacts } from './replay.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The module root: packages/pf-cli/test/replay → four levels up. */
export const REPO_ROOT = resolve(HERE, '..', '..', '..', '..');
export const GOLDEN_DIR = join(REPO_ROOT, 'conformance', 'golden', 'cli-unit');

export interface SuiteOptions extends Omit<ReplayOptions, 'repo' | 'hostPath'> {
  golden?: string;
  repo?: string;
  hostPath?: string;
  /** Test names to replay (empty = all). */
  only?: readonly string[];
  /** A pattern test names must match. */
  match?: RegExp;
  /** Go test files (groups.json keys, e.g. verbs_memory) whose tests to replay. */
  groups?: readonly string[];
  /** Replay known-unreplayable tests and runs too. */
  all?: boolean;
  /** Tests replayed at once. */
  jobs?: number;
  /** Called as each test finishes. */
  onResult?: (r: TestResult) => void;
  /** Facts override (tests; default known.ts). */
  facts?: (name: string) => TestFacts;
}

export interface Report {
  pf: string;
  golden: string;
  recordedAt: string;
  at: string;
  totals: { tests: number; pass: number; fail: number; unreplayable: number; runs: number; runsPass: number; runsFail: number; runsSkipped: number };
  tests: TestResult[];
}

/** The recorded tests by the Go test file that ran them (cli/<group>_test.go), frozen with the recording. */
export function loadGroups(): Record<string, string[]> {
  return JSON.parse(readFileSync(join(HERE, 'groups.json'), 'utf8')) as Record<string, string[]>;
}

/** The group (Go test file stem) of each test. */
export function groupOf(groups: Record<string, string[]>): Map<string, string> {
  const m = new Map<string, string>();
  for (const [g, names] of Object.entries(groups)) for (const n of names) m.set(n, g);
  return m;
}

/** A selection error (bad --only / --group): usage, not a crash. */
export class SelectionError extends Error {}

/** Selects the recorded tests to replay. */
export function selectTests(all: GoldenTest[], opt: Pick<SuiteOptions, 'only' | 'match' | 'groups'>): GoldenTest[] {
  let sel = all;
  if (opt.groups && opt.groups.length > 0) {
    const groups = loadGroups();
    const unknown = opt.groups.filter((g) => !Object.hasOwn(groups, g));
    if (unknown.length) throw new SelectionError(`no group: ${unknown.join(', ')} (groups.json keys are cli/<group>_test.go stems)`);
    const want = new Set(opt.groups.flatMap((g) => groups[g] ?? []));
    sel = sel.filter((g) => want.has(g.name));
  }
  if (opt.only && opt.only.length > 0) {
    const want = new Set(opt.only);
    const missing = [...want].filter((n) => !all.some((g) => g.name === n));
    if (missing.length) throw new SelectionError(`no recording for: ${missing.join(', ')}`);
    sel = sel.filter((g) => want.has(g.name));
  }
  if (opt.match) {
    const re = opt.match;
    sel = sel.filter((g) => re.test(g.name));
  }
  return sel;
}

/** The latest recording among the selection: the newest <Test>.meta.json's describe, else the manifest's. */
function recordedAtOf(golden: string, tests: GoldenTest[]): string {
  let at = '';
  let describe = '';
  for (const g of tests) {
    try {
      const m = JSON.parse(readFileSync(join(golden, `${g.name}.meta.json`), 'utf8')) as { describe?: string; recorded_at?: string };
      if ((m.recorded_at ?? '') > at) [at, describe] = [m.recorded_at ?? '', m.describe ?? ''];
    } catch {
      // not re-recorded since the per-test split
    }
  }
  if (describe !== '') return describe;
  try {
    const m = JSON.parse(readFileSync(join(golden, 'MANIFEST.json'), 'utf8')) as { until_per_test_meta?: { describe?: string } };
    return m.until_per_test_meta?.describe ?? '';
  } catch {
    return '';
  }
}

/** Replays the selection and answers the report. */
export async function replaySuite(opt: SuiteOptions): Promise<Report> {
  const golden = opt.golden ?? GOLDEN_DIR;
  const tests = selectTests(loadGoldenDir(golden), opt);
  const ropt: ReplayOptions = {
    ...opt,
    repo: opt.repo ?? REPO_ROOT,
    hostPath: opt.hostPath ?? process.env.PATH ?? '',
  };
  const facts = opt.facts ?? factsFor;
  const results: TestResult[] = new Array<TestResult>(tests.length);
  let next = 0;
  const jobs = Math.max(1, opt.jobs ?? Math.min(8, cpus().length));
  const worker = async () => {
    for (;;) {
      const i = next++;
      const g = tests[i];
      if (g === undefined) return;
      const f = opt.all ? {} : facts(g.name);
      const r = await replayTest({ ...g, runs: g.runs.map(hostPauseExpectation) }, ropt, f);
      results[i] = r;
      opt.onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, tests.length) }, worker));
  const recordedAt = recordedAtOf(golden, tests);
  const runs = results.flatMap((r) => r.runs);
  return {
    pf: opt.pf,
    golden,
    recordedAt,
    at: new Date().toISOString(),
    totals: {
      tests: results.length,
      pass: results.filter((r) => r.status === 'pass').length,
      fail: results.filter((r) => r.status === 'fail').length,
      unreplayable: results.filter((r) => r.status === 'unreplayable').length,
      runs: runs.length,
      runsPass: runs.filter((r) => r.status === 'pass').length,
      runsFail: runs.filter((r) => r.status === 'fail').length,
      runsSkipped: runs.filter((r) => r.status === 'skipped').length,
    },
    tests: results,
  };
}

/** One test's failure, readable (the first problems of each failing run). */
export function describeFailure(r: TestResult, perRun = 3): string {
  const lines = [`FAIL ${r.name}`];
  for (const run of r.runs) {
    if (run.status !== 'fail') continue;
    lines.push(`  run ${run.run} (${run.test}) pf ${run.argv.map((a) => JSON.stringify(a)).join(' ')}`);
    for (const p of run.problems.slice(0, perRun)) lines.push(`    - ${p}`);
    if (run.problems.length > perRun) lines.push(`    - ... ${run.problems.length - perRun} more`);
  }
  return lines.join('\n');
}
