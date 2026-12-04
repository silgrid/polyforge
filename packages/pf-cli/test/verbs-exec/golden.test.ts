// golden.test.ts — G1 for the execution-plane verbs (polyforge#286 dev.29 C5):
// the Go cli-unit goldens of submit, answer, pause, resume, wrap, override,
// params, ops and task, replayed (CR's test/replay, cut-list applied) against
// a bin/pf built from this tree.
//
// Every run of a C5 verb (or `pf help <C5 verb>`) must pass, or differ only by
// A1 — DAEMON-410's remedy names the station instead of the deleted
// `pf daemon ensure` (C0 interface.md §2). A run of another lane's verb is
// reported, never judged here (its lane's own G1 judges it).
//
// `submit --adopt-capsule` stays (owner 12-03): known.ts cutFor still cuts it
// as D5, so this suite replays those runs anyway.
//
// PF_C5_GOLDEN_REPORT=<file> writes the counts per test; PF_C5_GROUPS=a,b narrows
// the groups (the floor on passing runs then does not apply).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cutFor, factsFor, ruleFor } from '../replay/known.ts';
import { replaySuite } from '../replay/suite.ts';
import type { RunRec } from '../replay/golden.ts';
import type { TestFacts } from '../replay/replay.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The C5 verbs. */
export const C5_VERBS: ReadonlySet<string> = new Set(['submit', 'answer', 'pause', 'resume', 'wrap', 'override', 'params', 'ops', 'task']);

/** The brief's G1 groups (lanes/D29/C5/brief.md), then every other group a C5 verb runs in. */
export const GROUPS: readonly string[] = [
  'submit_adopt', 'wrap_nobundle', 'resume_paused_guidance', 'resume_accept_lost_work', 'w78_params', 'w79_params_verb',
  'verbs_override', 'override_tier', 'submit_output', 'submit_acceptance', 'pf27_submit_analysis',
  'w47_submit_progress_analysis', 'verbs_task', 'w72_task_show_attempts', 'owner_commands', 'ops_drain',
  'verbs_ops_status_origin', 'w350_resume_refusal', 'daemon',
  // the other groups with C5 runs
  'verbs_session', 'verbs', 'queue_child', 'w30_queue_submit', 'w516_lane_acceptance', 'w72_analysis_write_cli',
  'w18_routed_reads', 'c5_exclusive_create', 'exitcodes', 'errors', 'ops_models', 'ops_role', 'w291_shared_workspace',
  'w350_resolver', 'verbs_watch', 'help_extensions',
];

const GLOBAL_WITH_VALUE = new Set(['--profile', '--server', '--config', '--socket', '--user', '--api-key', '-profile', '-config', '-socket', '-user']);

/** The verb a run names past the global flags ("help:<verb>" for `pf help <verb>`). */
export function verbOf(argv: readonly string[]): string {
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-')) i += GLOBAL_WITH_VALUE.has(argv[i]!) ? 2 : 1;
  const v = argv[i] ?? '';
  return v === 'help' ? `help:${argv[i + 1] ?? ''}` : v;
}

/** A run this lane answers for. */
export function isC5(argv: readonly string[]): boolean {
  const v = verbOf(argv);
  return C5_VERBS.has(v.startsWith('help:') ? v.slice(5) : v);
}

/** known.ts with the cut-list applied, but `submit --adopt-capsule` kept (owner 12-03). */
function facts(name: string): TestFacts {
  const f = factsFor(name, false);
  f.skipRule = (run: RunRec) => {
    const rule = ruleFor(run);
    if (rule) return rule;
    if (verbOf(run.argv) === 'submit' && run.argv.some((a) => a.startsWith('--adopt-capsule'))) return undefined;
    return cutFor(run);
  };
  return f;
}

/** A1 (C0 interface.md §2): the only difference is DAEMON-410's remedy wording. */
export function onlyA1(problems: readonly string[]): boolean {
  return problems.length > 0 && problems.every((p) =>
    /^std(err|out) line \d+: first difference at offset \d+: want "…[^"]*(nothing was sent — start or repair the daemon with `pf daemon ensure`|start it with `pf daemon ensure`)/.test(p) &&
    /got "…[^"]*(start or repair the station|start the station) \(the workstation launcher runs it\)/.test(p));
}

/** otherLane: runs of another lane's verb (otherLanePass of them pass already: kernel-answered, or the verb landed). */
export interface Counts { runs: number; pass: number; allowedA1: number; skipped: number; otherLane: number; otherLanePass: number; fail: number }

const dir = mkdtempSync(join(tmpdir(), 'c5-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('G1: every replayed C5 run passes, or differs only by A1', { timeout: 600_000 }, async () => {
  const bin = join(dir, 'pf');
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const narrowed = (process.env.PF_C5_GROUPS ?? '').split(',').map((g) => g.trim()).filter(Boolean);
  const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, groups: narrowed.length > 0 ? narrowed : GROUPS, facts, runTimeoutMs: 30_000, jobs: 4 });
  const counts: Counts = { runs: 0, pass: 0, allowedA1: 0, skipped: 0, otherLane: 0, otherLanePass: 0, fail: 0 };
  const perTest: Record<string, Counts> = {};
  const fails: string[] = [];
  for (const t of rep.tests) {
    const c: Counts = (perTest[t.name] = { runs: 0, pass: 0, allowedA1: 0, skipped: 0, otherLane: 0, otherLanePass: 0, fail: 0 });
    for (const r of t.runs) {
      const bump = (k: keyof Counts): void => {
        counts[k]++;
        c[k]++;
      };
      bump('runs');
      if (r.status === 'skipped') bump('skipped');
      else if (!isC5(r.argv)) {
        bump('otherLane');
        if (r.status === 'pass') bump('otherLanePass');
      }
      else if (r.status === 'pass') bump('pass');
      else if (onlyA1(r.problems)) bump('allowedA1');
      else {
        bump('fail');
        fails.push(`${r.test} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.join('\n  ')}`);
      }
    }
  }
  if (process.env.PF_C5_GOLDEN_REPORT) writeFileSync(process.env.PF_C5_GOLDEN_REPORT, JSON.stringify({ counts, perTest }, null, 2) + '\n');
  assert.equal(fails.length, 0, `${fails.length} C5 run(s) differ from Go:\n\n${fails.slice(0, 8).join('\n\n')}`);
  if (narrowed.length === 0) assert.ok(counts.pass >= 200, JSON.stringify(counts));
  else assert.ok(counts.pass > 0, JSON.stringify(counts));
});
