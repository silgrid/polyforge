// golden.test.ts — G1 for the CLI kernel through CR's cli-unit replay
// (test/replay, cut-list applied): the goldens of Go's errors_test,
// exitcodes_test, stepctx_test, daemon_test and components_version_test,
// replayed against a bin/pf built from this tree. Two builds: the package
// as is, and a scratch copy carrying the test-only probes (probes.ts) as
// the cancel, pause and `watch <wi> --once` verbs, so the goldens that reach
// the kernel only through those verbs (error rendering, exit codes, the
// Cell resolver, the /aihub proxy, DAEMON-410) replay before C2/C5/C6 land.
//
// A run that fails is accepted only as
//   pending — its verb's lane has not landed ("pf: <verb>: not in this
//             build of the TS pf yet", or a watch run outside the probe), or
//   A1      — its one difference starts at DAEMON-410's remedy, which names
//             the station instead of the deleted `pf daemon ensure`
//             (interface.md §2; run.test.ts pins the whole TS text);
// anything else fails the test. PF_C0_GOLDEN_REPORT=<file> writes the counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite, type Report } from '../replay/suite.ts';
import { allowedFor } from '../verbs-watch/allowed.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const GROUPS = ['errors', 'exitcodes', 'stepctx', 'daemon', 'components_version'];

const dir = mkdtempSync(join(tmpdir(), 'c0-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function build(pkgDir: string, outfile: string): void {
  const r = spawnSync(process.execPath, [join(pkgDir, 'scripts', 'build.mjs'), '--outfile', outfile], { cwd: pkgDir, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(r.status, 0, r.stderr);
}

/** A scratch copy of the package whose src/verbs carries the probes. */
function probeBuild(outfile: string): void {
  const copy = join(dir, 'pkg');
  cpSync(join(pkg, 'src'), join(copy, 'src'), { recursive: true });
  cpSync(join(pkg, 'scripts'), join(copy, 'scripts'), { recursive: true });
  cpSync(join(pkg, 'package.json'), join(copy, 'package.json'));
  symlinkSync(join(pkg, '..', '..', 'node_modules'), join(dir, 'node_modules'));
  const probes = JSON.stringify(join(here, 'probes.ts'));
  for (const [d, names] of [['queue', ['cancel']], ['exec', ['pause']], ['watch', ['watch']]] as const) {
    mkdirSync(join(copy, 'src', 'verbs', d), { recursive: true });
    writeFileSync(join(copy, 'src', 'verbs', d, 'index.ts'), `import { probeVerbs } from ${probes};\nexport const verbs = { ${names.map((n) => `${JSON.stringify(n)}: probeVerbs[${JSON.stringify(n)}]`).join(', ')} };\n`);
  }
  build(copy, outfile);
}

type Counts = { runs: number; pass: number; pending: number; allowedA1: number; allowedC6: number; skipped: number; fail: number };

function judge(rep: Report, probes: boolean): { counts: Counts; fails: string[] } {
  const counts: Counts = { runs: 0, pass: 0, pending: 0, allowedA1: 0, allowedC6: 0, skipped: 0, fail: 0 };
  const fails: string[] = [];
  for (const t of rep.tests) {
    for (const r of t.runs) {
      counts.runs++;
      if (r.status === 'pass') counts.pass++;
      else if (r.status === 'skipped') counts.skipped++;
      else if (r.problems.some((p) => p.includes('not in this build of the TS pf yet')) || (probes && r.argv[0] === 'watch' && !(r.argv.length === 3 && r.argv[2] === '--once'))) counts.pending++;
      // CR reports the first difference with its context cut: the want side at the Go remedy, the got side at the station's
      else if (r.problems.length > 0 && r.problems.every((p) => /^std(err|out) line \d+: first difference at offset \d+: want "… nothing was sent — start or repair the daemon with `pf daemon ensure`|^std(err|out) line \d+: first difference at offset \d+: want "…[^"]*start it with `pf daemon ensure`/.test(p) && /got "…[^"]*(start or repair the station|start the station) \(the workstation launcher runs it\)/.test(p))) counts.allowedA1++;
      // a pf watch run C6 differs on by a cut (test/verbs-watch/allowed.ts, pinned in watch.test.ts)
      else if (allowedFor(t.name, r.run, r.problems) !== null) counts.allowedC6++;
      else {
        counts.fail++;
        fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
      }
    }
  }
  return { counts, fails };
}

const report: Record<string, Counts> = {};
test.after(() => {
  if (process.env.PF_C0_GOLDEN_REPORT) writeFileSync(process.env.PF_C0_GOLDEN_REPORT, JSON.stringify(report, null, 2) + '\n');
});

for (const kind of ['production', 'probes'] as const) {
  test(`golden G1 (${kind} bin/pf): every replayed run passes, waits for its verb lane, or differs only by A1`, { timeout: 300_000 }, async () => {
    const bin = join(dir, kind, 'pf');
    if (kind === 'production') build(pkg, bin);
    else probeBuild(bin);
    const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, groups: GROUPS, cut: true, runTimeoutMs: 30_000, jobs: 4 });
    const { counts, fails } = judge(rep, kind === 'probes');
    report[kind] = counts;
    assert.equal(fails.length, 0, fails.slice(0, 6).join('\n\n'));
    assert.ok(counts.pass >= (kind === 'production' ? 18 : 70), JSON.stringify(counts));
  });
}
