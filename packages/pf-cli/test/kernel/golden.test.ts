// golden.test.ts — G1 for the whole CLI through CR's cli-unit replay (test/replay): every recorded test of
// conformance/golden/cli-unit, replayed against a bin/pf built from this tree. The recording is the TS pf's own
// (re-recorded in dev.30, test/replay/record.ts), so every run must pass as recorded, whatever verb it runs; a test
// or run the replay cannot reproduce (known.ts) is skipped. One replay of the whole recording, built once, judges
// what dev.29's seven per-lane replays (kernel, admin, config, exec, queue, watch, workflows) judged in subsets.
// PF_G1_GOLDEN_REPORT=<file> writes the counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/**
 * The passing runs the recording must keep (it has about 1035): a known.ts entry or a re-recording that loses more
 * than a few dozen fails here, as losing any one lane's runs failed that lane's replay.
 */
const MIN_PASS = 1000;

const dir = mkdtempSync(join(tmpdir(), 'pf-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('G1: every recorded run of the whole cli-unit recording passes as recorded, or is a known gap', { timeout: 900_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, runTimeoutMs: 30_000, jobs: 6 });
  const counts = { tests: rep.tests.length, runs: 0, pass: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const t of rep.tests) {
    for (const r of t.runs) {
      counts.runs++;
      counts[r.status]++;
      if (r.status === 'fail') fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.slice(0, 4).join('\n  ')}`);
    }
  }
  if (process.env.PF_G1_GOLDEN_REPORT) writeFileSync(process.env.PF_G1_GOLDEN_REPORT, JSON.stringify(counts, null, 2) + '\n');
  assert.equal(fails.length, 0, `${fails.length} run(s) differ from the recording:\n\n${fails.slice(0, 8).join('\n\n')}`);
  assert.ok(counts.pass >= MIN_PASS, JSON.stringify(counts));
});
