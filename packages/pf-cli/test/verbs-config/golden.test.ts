// golden.test.ts — G1 for `pf config` and `pf init` through CR's cli-unit replay (test/replay; polyforge#286
// dev.29 C4), replayed against a bin/pf built from this tree — the `pf workflows` runs of the same groups go
// through C7's verb (the listing is C7's, main-session ruling 12-04). The recording is the TS pf's own
// (re-recorded in dev.30, test/replay/record.ts): every run must pass as recorded; a run the replay cannot
// reproduce (known.ts) is skipped. C4_GOLDEN_REPORT=<file> writes the per-group counts and every judged run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGroups, replaySuite, type Report } from '../replay/suite.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The brief's G1 groups (TS-SPLIT §4 C4) and the other groups whose runs reach config or init. */
export const G1_GROUPS = [
  'verbs_config', 'config_workspace', 'config_workflows', 'config_cas', 'w291_shared_workspace', 'w521_skip_key',
  'w51_error_patterns_config', 'w501_agent_language_key', 'w159_container_engine',
];
export const MORE_GROUPS = [
  'w36_by_key', 'w78_params', 'w433_lane_set_wiring', 'w18_routed_reads', 'doctor_workspace', 'w350_resolver',
  'w286_workflows_host_catalog', 'w521_workflows_skip',
];

type Counts = { tests: number; runs: number; pass: number; skipped: number; fail: number };

export function judge(rep: Report, groups: Record<string, string[]>): { byGroup: Record<string, Counts>; fails: string[]; runs: string[] } {
  const groupOf = new Map<string, string>();
  for (const [g, names] of Object.entries(groups)) for (const n of names) groupOf.set(n, g);
  const byGroup: Record<string, Counts> = {};
  const fails: string[] = [];
  const runs: string[] = [];
  for (const t of rep.tests) {
    const g = groupOf.get(t.name) ?? '?';
    const c = (byGroup[g] ??= { tests: 0, runs: 0, pass: 0, skipped: 0, fail: 0 });
    c.tests++;
    for (const r of t.runs) {
      c.runs++;
      const verdict: 'pass' | 'skipped' | 'fail' = r.status;
      c[verdict]++;
      runs.push(`${verdict}\t${g}\t${t.name}#${r.run}\t${JSON.stringify(r.argv)}${r.reason ? '\t' + r.reason : ''}`);
      if (verdict === 'fail') fails.push(`${t.name} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.slice(0, 4).join('\n  ')}`);
    }
  }
  return { byGroup, fails, runs };
}

const dir = mkdtempSync(join(tmpdir(), 'c4-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('golden G1: every config/init run (and the workflows runs of its groups) passes as recorded', { timeout: 600_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, groups: [...G1_GROUPS, ...MORE_GROUPS], runTimeoutMs: 30_000, jobs: 4 });
  const { byGroup, fails, runs } = judge(rep, loadGroups());
  if (process.env.C4_GOLDEN_REPORT) writeFileSync(process.env.C4_GOLDEN_REPORT, JSON.stringify({ byGroup, runs }, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 8).join('\n\n'));
  const pass = Object.values(byGroup).reduce((n, c) => n + c.pass, 0);
  assert.ok(pass >= 80, JSON.stringify(byGroup));
});
