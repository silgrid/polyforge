// suite.ts — replays the whole cli-unit recording (or a selection) and builds the report (polyforge#286
// dev.29 CR). Used by run.ts (the command line) and replay.test.ts (node --test).

import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGoldenDir, type GoldenTest } from './golden.ts';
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

/** Selects the recorded tests to replay. */
export function selectTests(all: GoldenTest[], opt: Pick<SuiteOptions, 'only' | 'match'>): GoldenTest[] {
  let sel = all;
  if (opt.only && opt.only.length > 0) {
    const want = new Set(opt.only);
    const missing = [...want].filter((n) => !all.some((g) => g.name === n));
    if (missing.length) throw new Error(`no recording for: ${missing.join(', ')}`);
    sel = sel.filter((g) => want.has(g.name));
  }
  if (opt.match) {
    const re = opt.match;
    sel = sel.filter((g) => re.test(g.name));
  }
  return sel;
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
      const r = await replayTest(g, ropt, f);
      results[i] = r;
      opt.onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, tests.length) }, worker));
  let recordedAt = '';
  try {
    recordedAt = (JSON.parse(readFileSync(join(golden, 'MANIFEST.json'), 'utf8')) as { describe?: string }).describe ?? '';
  } catch {
    // no manifest
  }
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
