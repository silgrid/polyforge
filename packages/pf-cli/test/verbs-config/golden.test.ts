// golden.test.ts — G1 for `pf config` and `pf init` through CR's cli-unit replay (test/replay, cut-list applied;
// polyforge#286 dev.29 C4), replayed against a bin/pf built from this tree — the `pf workflows` runs of the same
// groups go through C7's verb (the listing is C7's, main-session ruling 12-04).
//
// The replay runs over a copy of the recording with the registered allowed differences applied (allowed.ts:
// no flock file; the station named instead of `pf daemon ensure`; `pf help workflows` without the release
// fallback). A run that still fails is accepted only as pending — its verb belongs to a lane not landed yet
// (the kernel's "pf: <verb>: not in this build of the TS pf yet", `workflows simulate` included); config,
// init and the workflows listing/validate/show/check never are. Anything else fails the test.
// C4_GOLDEN_REPORT=<file> writes the per-group counts and every judged run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGroups, replaySuite, type Report } from '../replay/suite.ts';
import { allowedGolden } from './allowed.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The brief's G1 groups (TS-SPLIT §4 C4) and the other groups whose runs reach config or init. */
export const G1_GROUPS = [
  'verbs_config', 'config_workspace', 'config_workflows', 'config_cas', 'w291_shared_workspace', 'w521_skip_key',
  'w521_config_workspace_skip', 'w51_error_patterns_config', 'w501_agent_language_key', 'w159_container_engine',
];
export const MORE_GROUPS = [
  'w36_by_key', 'w78_params', 'w433_lane_set_wiring', 'w18_routed_reads', 'doctor_workspace', 'w350_resolver',
  'w286_workflows_host_catalog', 'w521_workflows_skip',
];

type Counts = { tests: number; runs: number; pass: number; skipped: number; pending: number; fail: number };

/** pending: the run's verb is another lane's, not landed ("pf: <verb>: not in this build"); config, init and the workflows faces C7 landed never are. */
function pendingRun(problems: readonly string[]): boolean {
  const m = problems.map((p) => /pf: ([a-z -]+): not in this build of the TS pf yet/.exec(p)).find((x) => x !== null);
  return m !== undefined && m[1] !== 'config' && m[1] !== 'init' && m[1] !== 'workflows';
}

export function judge(rep: Report, groups: Record<string, string[]>): { byGroup: Record<string, Counts>; fails: string[]; runs: string[] } {
  const groupOf = new Map<string, string>();
  for (const [g, names] of Object.entries(groups)) for (const n of names) groupOf.set(n, g);
  const byGroup: Record<string, Counts> = {};
  const fails: string[] = [];
  const runs: string[] = [];
  for (const t of rep.tests) {
    const g = groupOf.get(t.name) ?? '?';
    const c = (byGroup[g] ??= { tests: 0, runs: 0, pass: 0, skipped: 0, pending: 0, fail: 0 });
    c.tests++;
    for (const r of t.runs) {
      c.runs++;
      let verdict: 'pass' | 'skipped' | 'pending' | 'fail';
      if (r.status === 'pass') verdict = 'pass';
      else if (r.status === 'skipped') verdict = 'skipped';
      else if (pendingRun(r.problems)) verdict = 'pending';
      else verdict = 'fail';
      c[verdict]++;
      runs.push(`${verdict}\t${g}\t${t.name}#${r.run}\t${JSON.stringify(r.argv)}${r.reason ? '\t' + r.reason : ''}`);
      if (verdict === 'fail') fails.push(`${t.name} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.slice(0, 4).join('\n  ')}`);
    }
  }
  return { byGroup, fails, runs };
}

const dir = mkdtempSync(join(tmpdir(), 'c4-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('golden G1: every config/init run (and the workflows runs of its groups) passes, or waits for its verb lane', { timeout: 600_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  mkdirSync(join(dir, 'work'));
  const golden = allowedGolden(join(dir, 'work'));
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, golden: golden.dir, groups: [...G1_GROUPS, ...MORE_GROUPS], cut: true, runTimeoutMs: 30_000, jobs: 4 });
  const { byGroup, fails, runs } = judge(rep, loadGroups());
  if (process.env.C4_GOLDEN_REPORT) writeFileSync(process.env.C4_GOLDEN_REPORT, JSON.stringify({ rewritten: { lockEntries: golden.lockEntries, texts: golden.texts }, byGroup, runs }, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 8).join('\n\n'));
  const pass = Object.values(byGroup).reduce((n, c) => n + c.pass, 0);
  assert.ok(pass >= 80, JSON.stringify(byGroup));
});
