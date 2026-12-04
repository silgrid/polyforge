// golden.test.ts — G1 for the queue and memory verbs (polyforge#286 dev.29
// C2): every cli-unit run of queue, cancel, recall, remember and memory
// (and `pf help <one of them>`), replayed through CR's harness (cut-list
// applied) against a bin/pf built from this tree, matches the Go golden —
// exit, stdout, stderr, the requests sent and the files written. The
// recording is the whole of conformance/golden/cli-unit, not only C2's
// groups: a run of these verbs inside another lane's Go test counts too.
//
// A failing run of these verbs is accepted only as
//   A1 — its one difference starts at DAEMON-410's remedy, which names the
//        station instead of the deleted `pf daemon ensure` (C0
//        interface.md §2, an allowed difference T registers).
// PF_C2_GOLDEN_REPORT=<file> writes the per-test counts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySuite } from '../replay/suite.ts';
import type { RunResult } from '../replay/replay.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The verbs this lane owns (C0 interface.md §1.2, dir queue). */
export const C2_VERBS: ReadonlySet<string> = new Set(['queue', 'cancel', 'recall', 'remember', 'memory']);

/** The global flags that take a value (cli.go Run's set); the rest are bool. */
const GLOBAL_VALUED = new Set(['config', 'server', 'api-key', 'socket', 'user', 'profile']);

/** The verb an argv runs (after the global flags; `help <verb>` counts as that verb), "" when none. */
export function verbOf(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') return argv[i + 1] ?? '';
    if (!a.startsWith('-') || a === '-') return a === 'help' && argv.length === i + 2 ? argv[i + 1]! : a;
    const name = a.replace(/^--?/, '').split('=')[0]!;
    if (GLOBAL_VALUED.has(name) && !a.includes('=')) i++;
  }
  return '';
}

/** A1: the only difference is DAEMON-410's remedy text (station instead of `pf daemon ensure`). */
function allowedA1(r: RunResult): boolean {
  return r.problems.length > 0 && r.problems.every((p) =>
    (/^std(err|out) line \d+: first difference at offset \d+: want "… nothing was sent — start or repair the daemon with `pf daemon ensure`/.test(p) ||
      /^std(err|out) line \d+: first difference at offset \d+: want "…[^"]*start it with `pf daemon ensure`/.test(p)) &&
    /got "…[^"]*(start or repair the station|start the station) \(the workstation launcher runs it\)/.test(p));
}

const dir = mkdtempSync(join(tmpdir(), 'c2-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('G1: every replayed run of queue/cancel/recall/remember/memory matches the Go golden (A1 aside)', { timeout: 600_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, cut: true, runTimeoutMs: 30_000, jobs: 6 });
  const counts = { runs: 0, pass: 0, allowedA1: 0, skipped: 0, fail: 0 };
  const perTest: Record<string, { runs: number; pass: number; a1: number; skipped: number; fail: number; others: number; othersPass: number }> = {};
  const fails: string[] = [];
  for (const t of rep.tests) {
    for (const r of t.runs) {
      const mine = C2_VERBS.has(verbOf(r.argv));
      const row = (perTest[t.name] ??= { runs: 0, pass: 0, a1: 0, skipped: 0, fail: 0, others: 0, othersPass: 0 });
      if (!mine) {
        row.others++;
        if (r.status === 'pass') row.othersPass++;
        continue;
      }
      counts.runs++;
      row.runs++;
      if (r.status === 'pass') {
        counts.pass++;
        row.pass++;
      } else if (r.status === 'skipped') {
        counts.skipped++;
        row.skipped++;
      } else if (allowedA1(r)) {
        counts.allowedA1++;
        row.a1++;
      } else {
        counts.fail++;
        row.fail++;
        fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.slice(0, 4).join('\n  ')}`);
      }
    }
  }
  if (process.env.PF_C2_GOLDEN_REPORT) {
    const mineOnly = Object.fromEntries(Object.entries(perTest).filter(([, v]) => v.runs > 0));
    writeFileSync(process.env.PF_C2_GOLDEN_REPORT, JSON.stringify({ counts, tests: mineOnly }, null, 2) + '\n');
  }
  assert.equal(fails.length, 0, `${fails.length} failing run(s):\n` + fails.slice(0, 8).join('\n\n'));
  assert.ok(counts.pass >= 150, JSON.stringify(counts));
});

test('verbOf: the verb after the global flags; help <verb> is that verb', { timeout: 5_000 }, () => {
  assert.equal(verbOf(['--json', 'recall', '--project', 'p']), 'recall');
  assert.equal(verbOf(['--profile', 'w', '--json', 'queue']), 'queue');
  assert.equal(verbOf(['--socket=/x', 'memory', 'show', 'mem_1']), 'memory');
  assert.equal(verbOf(['help', 'remember']), 'remember');
  assert.equal(verbOf(['help']), 'help');
  assert.equal(verbOf(['--json']), '');
});
