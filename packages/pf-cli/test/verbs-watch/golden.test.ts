// golden.test.ts — C6's G1 gate through CR's cli-unit replay (cut-list
// applied): every recorded `pf watch` / `pf step` run (and `pf help` of
// them) of the Go tests verbs_watch, w287_watch_transcript, verbs_step,
// stepctx, errors, exitcodes, daemon and w350_resolver, replayed against a
// bin/pf built from this tree. A run is judged pass, skipped (CR's cut or
// known gaps), or an allowed difference (allowed.ts — each pinned exactly
// in watch.test.ts); anything else fails. Runs of other verbs are their
// lanes'. Then the built bin/pf's step verb answers the same with and
// without NODE_COMPILE_CACHE (G7: the station sets it, C0 §5).
// PF_C6_GOLDEN_REPORT=<file> writes the counts and the allowed runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';
import { acceptedBy, allowedGolden } from '../replay/allowed.ts';
import { fakeStation } from '../verbs-step/station.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const GROUPS = ['verbs_watch', 'w287_watch_transcript', 'verbs_step', 'stepctx', 'errors', 'exitcodes', 'daemon', 'w350_resolver'];

const dir = mkdtempSync(join(tmpdir(), 'c6-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'pf');

function build(): void {
  const r = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(r.status, 0, r.stderr);
}

/** Go verbOf over the global flags: the verb and the word after it. */
function verbOf(argv: readonly string[]): [string, string] {
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-')) i += ['--profile', '--server', '--config', '--socket', '--user', '--api-key'].includes(argv[i]!) ? 2 : 1;
  return [argv[i] ?? '', argv[i + 1] ?? ''];
}
const mine = (argv: readonly string[]): boolean => {
  const [v, sub] = verbOf(argv);
  return v === 'watch' || v === 'step' || (v === 'help' && (sub === 'watch' || sub === 'step'));
};

test('G1: every recorded pf watch / pf step run passes, is skipped by the cut, or is an allowed difference', { timeout: 300_000 }, async () => {
  build();
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, golden: allowedGolden(join(dir, 'allowed')).dir, groups: GROUPS, cut: true, runTimeoutMs: 30_000, jobs: 4 });
  const counts = { runs: 0, pass: 0, skipped: 0, allowed: 0, fail: 0 };
  const allowed: string[] = [];
  const fails: string[] = [];
  const byTest = new Map<string, { runs: number; pass: number }>();
  for (const t of rep.tests) {
    for (const r of t.runs) {
      if (!mine(r.argv)) continue;
      counts.runs++;
      const bt = byTest.get(t.name) ?? { runs: 0, pass: 0 };
      bt.runs++;
      byTest.set(t.name, bt);
      if (r.status === 'pass') {
        counts.pass++;
        bt.pass++;
        continue;
      }
      if (r.status === 'skipped') {
        counts.skipped++;
        continue;
      }
      const a = acceptedBy(t.name, r.run, r.problems);
      if (a) {
        counts.allowed++;
        allowed.push(`${t.name} run ${r.run}: ${a.id} ${a.why}`);
      } else {
        counts.fail++;
        fails.push(`${t.name} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
      }
    }
  }
  if (process.env.PF_C6_GOLDEN_REPORT) writeFileSync(process.env.PF_C6_GOLDEN_REPORT, JSON.stringify({ counts, byTest: Object.fromEntries(byTest), allowed }, null, 2) + '\n');
  assert.equal(fails.length, 0, fails.slice(0, 6).join('\n\n'));
  assert.ok(counts.pass >= 75, JSON.stringify(counts));
});

test('G7: the bin/pf step verb answers the same with and without NODE_COMPILE_CACHE', { timeout: 60_000 }, async () => {
  if (!readdirSync(dir).includes('pf')) build();
  const cache = mkdtempSync(join(tmpdir(), 'c6-ncc-'));
  const st = await fakeStation(() => ({ body: '{"call":3,"step":"build","round":1,"spawn":2,"status":"done","path":"artifacts/handoff.md"}' }));
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'c6-ncc-cwd-'));
    writeFileSync(join(cwd, 'h.md'), 'body\n');
    const base = { PATH: process.env.PATH!, HOME: cwd, XDG_CONFIG_HOME: join(cwd, 'xdg'), PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm', PF_DAEMON_SOCKET: st.sock, PF_STEP_TOKEN: 'pfst_x' };
    // async: the fake station answers from this process's event loop
    const pfRun = (env: Record<string, string>): Promise<[number, string, string]> =>
      new Promise((ok) => {
        execFile(process.execPath, [bin, 'step', 'handoff', '--status', 'done', '--body', '@h.md'], { cwd, env, encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => {
          ok([err ? ((err as { code?: number }).code ?? -1) : 0, stdout, stderr]);
        });
      });
    for (const ncc of [undefined, cache, cache]) {
      const env: Record<string, string> = { ...base };
      if (ncc) env.NODE_COMPILE_CACHE = ncc;
      assert.deepEqual(await pfRun(env), [0, 'handed off done (step build, round 1, spawn 2): the section is appended to artifacts/handoff.md — now end your turn\n', '']);
    }
    assert.ok(readdirSync(cache).length > 0, 'the compile cache was written');
    assert.deepEqual(new Set(st.seen.map((s) => s.body)).size, 1);
    assert.equal(st.seen.length, 3);
    rmSync(cwd, { recursive: true, force: true });
  } finally {
    await st.close();
    rmSync(cache, { recursive: true, force: true });
  }
});
