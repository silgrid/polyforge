// golden.test.ts — G1 for the CLI kernel through CR's cli-unit replay
// (test/replay): the recorded runs of the errors, exitcodes, stepctx and
// daemon groups (error rendering, exit codes, the Cell resolver, the /aihub
// proxy, DAEMON-410), replayed against a bin/pf built from this tree. The
// recording is the TS pf's own (re-recorded in dev.30, test/replay/record.ts),
// so every run must pass as recorded; a run the replay cannot reproduce
// (known.ts) is skipped. PF_C0_GOLDEN_REPORT=<file> writes the counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const GROUPS = ['errors', 'exitcodes', 'stepctx', 'daemon'];

const dir = mkdtempSync(join(tmpdir(), 'c0-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('golden G1 (bin/pf): every replayed run of the kernel groups passes as recorded', { timeout: 300_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, groups: GROUPS, runTimeoutMs: 30_000, jobs: 4 });
  const counts = { runs: 0, pass: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const t of rep.tests) {
    for (const r of t.runs) {
      counts.runs++;
      if (r.status === 'pass') counts.pass++;
      else if (r.status === 'skipped') counts.skipped++;
      else {
        counts.fail++;
        fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
      }
    }
  }
  if (process.env.PF_C0_GOLDEN_REPORT) writeFileSync(process.env.PF_C0_GOLDEN_REPORT, JSON.stringify(counts, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 6).join('\n\n'));
  assert.ok(counts.pass >= 70, JSON.stringify(counts));
});
