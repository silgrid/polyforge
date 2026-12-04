// replay.test.ts — G1 for `pf workflows` through CR's cli-unit replay
// (test/replay, cut-list applied): the goldens of the Go test files that
// run the workflows verb, replayed against a bin/pf built from this tree.
//
// Every run of the listing, validate, show and check must pass. A run of
// another lane's verb (queue: C2, config set: C4) or of `workflows
// simulate` (the simulate engine, D2e) is accepted only as pending — "pf:
// <verb>: not in this build of the TS pf yet"; a run the replay skips
// (doctor's host facts) is skipped. Anything else fails the test.
// The replay runs over a copy of the recording with the registered allowed
// differences applied (C4's test/verbs-config/allowed.ts: no flock file
// beside a written config file; the station named instead of the deleted
// `pf daemon ensure`; `pf help workflows` without the release fallback).
// PF_C7_REPLAY_REPORT=<file> writes the counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';
import { allowedGolden } from '../verbs-config/allowed.ts';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'c7-replay-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** The Go test files whose goldens run `pf workflows` (CR groups.json): the brief's gate groups, then the others found by argv. */
export const GROUPS = [
  'verbs_workflow', 'w286_workflows_show', 'w286_workflows_check', 'w286_workflows_host_catalog', 'w433_lane_set_wiring',
  'w521_workflows_skip', 'w286_validate_mirror', 'w286_workflows_simulate', 'config_workflows',
  'w286_review_fixes', 'w18_routed_reads', 'w291_shared_workspace', 'w36_by_key', 'w516_lane_acceptance', 'w521_skip_key', 'w78_params',
];

/** The global flags that take a value (cli.go Run). */
const valued = new Set(['--config', '-config', '--socket', '-socket', '--user', '-user', '--profile', '-profile', '--server', '-server', '--api-key', '-api-key']);

/** The verb a recorded argv runs and its workflows subcommand ("list" for the listing). */
export function verbOf(argv: readonly string[]): { verb: string; sub: string } {
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-')) i += valued.has(argv[i]!) ? 2 : 1;
  const verb = argv[i] ?? '';
  if (verb !== 'workflows') return { verb, sub: '' };
  // the first positional after the verb (the workflows flags --cwd, --workspace, --scenarios, --scenario take a value)
  let next = '';
  for (let j = i + 1; j < argv.length; j++) {
    const a = argv[j]!;
    if (!a.startsWith('-')) {
      next = a;
      break;
    }
    if (!a.includes('=') && /^--?(cwd|workspace|scenarios|scenario)$/.test(a)) j++;
  }
  return { verb, sub: ['validate', 'show', 'check', 'simulate'].includes(next) ? next : 'list' };
}

test('verbOf: the verb after the global flags', { timeout: 10_000 }, () => {
  assert.deepEqual(verbOf(['--json', 'workflows', 'show', 'x']), { verb: 'workflows', sub: 'show' });
  assert.deepEqual(verbOf(['--config', 'c.toml', 'workflows', '--cwd', 'd']), { verb: 'workflows', sub: 'list' });
  assert.deepEqual(verbOf(['--profile', 'alpha', 'workflows', 'validate']), { verb: 'workflows', sub: 'validate' });
  assert.deepEqual(verbOf(['workflows', '--cwd', 'show', 'check']), { verb: 'workflows', sub: 'check' });
  assert.deepEqual(verbOf(['--json', 'queue']), { verb: 'queue', sub: '' });
});

test('G1 replay: every listing/validate/show/check run passes; other lanes\' verbs and simulate wait as pending', { timeout: 300_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const golden = allowedGolden(dir).dir;
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, golden, groups: GROUPS, cut: true, runTimeoutMs: 30_000, jobs: 4 });
  const counts = { runs: 0, pass: 0, workflowsPass: 0, pending: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const t of rep.tests) {
    for (const r of t.runs) {
      counts.runs++;
      const { verb, sub } = verbOf(r.argv);
      const ours = verb === 'workflows' && sub !== 'simulate';
      if (r.status === 'pass') {
        counts.pass++;
        if (ours) counts.workflowsPass++;
      } else if (r.status === 'skipped') counts.skipped++;
      else if (!ours && r.problems.some((p) => p.includes('not in this build of the TS pf yet'))) counts.pending++;
      else {
        counts.fail++;
        fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
      }
    }
  }
  if (process.env.PF_C7_REPLAY_REPORT) writeFileSync(process.env.PF_C7_REPLAY_REPORT, JSON.stringify(counts, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 6).join('\n\n'));
  assert.ok(counts.workflowsPass >= 100, JSON.stringify(counts));
});
