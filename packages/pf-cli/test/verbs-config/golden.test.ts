// golden.test.ts — G1 for `pf config`, `pf init` and the `pf workflows` listing through CR's cli-unit replay
// (test/replay, cut-list applied; polyforge#286 dev.29 C4). Two builds of bin/pf: the package as is, and a
// scratch copy carrying a test-only `workflows` verb whose listing face is runWorkflowsList (the real verb
// module is C7's; its other subcommands answer "not in this build" here).
//
// The replay runs over a copy of the recording with the registered allowed differences applied (ALLOWED):
//   A-C4-1  no flock file: Go's writers left <file>.lock / .polyforge.lock beside every file they wrote; the
//           TS writer lock is a directory removed after the write (F16, R1) — those entries leave tree_after;
//   A-C4-2  the remedies naming the deleted `pf daemon ensure` name the station (TS-SPLIT §9.1 text list).
// A run that still fails is accepted only as pending — its verb belongs to a lane not landed yet (the kernel's
// "pf: <verb>: not in this build of the TS pf yet", or a `workflows` subcommand other than the listing) —
// anything else fails the test. C4_GOLDEN_REPORT=<file> writes the per-group counts and every judged run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOLDEN_DIR, loadGroups, replaySuite, type Report } from '../replay/suite.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

/** The brief's G1 groups (TS-SPLIT §4 C4) and the other groups whose runs reach config, init or the listing. */
export const G1_GROUPS = [
  'verbs_config', 'config_workspace', 'config_workflows', 'config_cas', 'w291_shared_workspace', 'w521_skip_key',
  'w521_config_workspace_skip', 'w51_error_patterns_config', 'w501_agent_language_key', 'w159_container_engine',
];
export const MORE_GROUPS = [
  'w36_by_key', 'w78_params', 'w433_lane_set_wiring', 'w18_routed_reads', 'doctor_workspace', 'w350_resolver',
  'w286_workflows_host_catalog', 'w521_workflows_skip',
];

/** The registered allowed differences, applied to a copy of the recording. */
export const ALLOWED = {
  lockFile: /(?:^|\/)(?:cli(?:-[a-z0-9-]+)?\.toml\.lock|\.polyforge\.lock)$/,
  text: [
    ['; start it (pf daemon ensure) and retry', '; start the station (the workstation launcher runs it) and retry'],
    ['; start it (pf daemon ensure)', '; start the station (the workstation launcher runs it)'],
  ] as const,
};

type Rec = Record<string, unknown> & { kind?: string; stdout?: string; stderr?: string; files?: Record<string, string>; tree?: Record<string, unknown>; tree_after?: Record<string, unknown> };

/** A copy of the recording with ALLOWED applied; answers its dir and how many entries/texts it rewrote. */
function allowedGolden(into: string): { dir: string; lockEntries: number; texts: number } {
  const dir = join(into, 'golden');
  mkdirSync(dir, { recursive: true });
  let lockEntries = 0;
  let texts = 0;
  for (const name of readdirSync(GOLDEN_DIR)) {
    const src = join(GOLDEN_DIR, name);
    if (!name.endsWith('.jsonl')) {
      cpSync(src, join(dir, name));
      continue;
    }
    const lines = readFileSync(src, 'utf8').split('\n').map((line) => {
      if (line.trim() === '') return line;
      const r = JSON.parse(line) as Rec;
      if (r.kind !== 'run') return line;
      let changed = false;
      for (const field of ['files', 'tree_after'] as const) {
        const m = r[field] as Record<string, unknown> | undefined;
        if (!m) continue;
        for (const p of Object.keys(m)) {
          if (ALLOWED.lockFile.test(p)) {
            delete m[p];
            lockEntries++;
            changed = true;
          }
        }
      }
      for (const field of ['stdout', 'stderr'] as const) {
        let s = r[field] as string | undefined;
        if (s === undefined) continue;
        for (const [go, ts] of ALLOWED.text) {
          if (s.includes(go)) {
            s = s.replaceAll(go, ts);
            texts++;
            changed = true;
          }
        }
        r[field] = s;
      }
      return changed ? JSON.stringify(r) : line;
    });
    writeFileSync(join(dir, name), lines.join('\n'));
  }
  return { dir, lockEntries, texts };
}

function build(pkgDir: string, outfile: string): void {
  const r = spawnSync(process.execPath, [join(pkgDir, 'scripts', 'build.mjs'), '--outfile', outfile], { cwd: pkgDir, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(r.status, 0, r.stderr);
}

/** The test-only `workflows` verb: Go's flag set and dispatch, the listing through runWorkflowsList, the rest C7's. */
const WORKFLOWS_PROBE = `
import { VerbMissingError } from '../../kernel/command.ts';
import { runWorkflowsList } from '../config/workflows.ts';
const subs = ['validate', 'show', 'check', 'simulate'];
export const verbs = {
  workflows: {
    usage: 'pf workflows [--cwd <dir>]',
    setup(fs) {
      fs.string('cwd', '', 'a directory inside a mapped workspace: adds its projects\\' effective chains');
      fs.string('workspace', '', 'validate: the workspace whose lane set (built-in + its user lanes) is judged (a directory)');
      fs.string('scenarios', '', 'check: the directory of test scenarios the acceptance carriers are judged over (default <lane-dir>/tests)');
      fs.string('scenario', '', 'simulate: a test scenario file, or a directory of them (*.yaml)');
      fs.bool('auto', false, 'simulate: add the generated scenarios');
    },
    async run(cli, fs, args) {
      if (args.length > 0 && subs.includes(args[0])) throw new VerbMissingError('workflows');
      if (fs.lookup('workspace').value.string() !== '') throw new Error('workflows: --workspace belongs to \`pf workflows validate\`');
      const bad = [];
      fs.visit((f) => { if (f.name !== 'cwd') bad.push('--' + f.name); });
      if (bad.length > 0) throw new Error('workflows: ' + bad.join(', ') + ' belongs to another \`pf workflows\` subcommand (see \`pf help workflows\`)');
      return runWorkflowsList(cli, fs, args);
    },
  },
};
`;

/** A scratch copy of the package whose src/verbs carries the workflows probe. */
function probeBuild(dir: string, outfile: string): void {
  const copy = join(dir, 'pkg');
  cpSync(join(pkg, 'src'), join(copy, 'src'), { recursive: true });
  cpSync(join(pkg, 'scripts'), join(copy, 'scripts'), { recursive: true });
  cpSync(join(pkg, 'package.json'), join(copy, 'package.json'));
  symlinkSync(join(pkg, '..', '..', 'node_modules'), join(dir, 'node_modules'));
  mkdirSync(join(copy, 'src', 'verbs', 'workflows'), { recursive: true });
  writeFileSync(join(copy, 'src', 'verbs', 'workflows', 'index.ts'), WORKFLOWS_PROBE);
  build(copy, outfile);
}

type Counts = { tests: number; runs: number; pass: number; skipped: number; pending: number; fail: number };

/**
 * pending: the run's verb is another lane's (not landed) — config, init and (in the probe build) the workflows
 * listing never are; `pf help workflows` and the workflows subcommands are C7's.
 */
function pendingRun(argv: readonly string[], problems: readonly string[], listingWired: boolean): boolean {
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-')) i += ['--profile', '--config', '--socket', '--user'].includes(argv[i]!) ? 2 : 1;
  const [verb, sub] = [argv[i] ?? '', argv[i + 1] ?? ''];
  if (verb === 'help' && sub === 'workflows') return true;
  if (verb === 'workflows') return !listingWired || ['validate', 'show', 'check', 'simulate'].includes(sub);
  const m = problems.map((p) => /pf: ([a-z-]+): not in this build of the TS pf yet/.exec(p)).find((x) => x !== null);
  return m !== undefined && m[1] !== 'config' && m[1] !== 'init';
}

export function judge(rep: Report, groups: Record<string, string[]>, listingWired: boolean): { byGroup: Record<string, Counts>; fails: string[]; runs: string[] } {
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
      let verdict: string;
      if (r.status === 'pass') verdict = 'pass';
      else if (r.status === 'skipped') verdict = 'skipped';
      else if (pendingRun(r.argv, r.problems, listingWired)) verdict = 'pending';
      else verdict = 'fail';
      c[verdict as keyof Counts]++;
      runs.push(`${verdict}\t${g}\t${t.name}#${r.run}\t${JSON.stringify(r.argv)}${r.reason ? '\t' + r.reason : ''}`);
      if (verdict === 'fail') fails.push(`${t.name} run ${r.run} ${JSON.stringify(r.argv)}:\n  ${r.problems.slice(0, 4).join('\n  ')}`);
    }
  }
  return { byGroup, fails, runs };
}

const dir = mkdtempSync(join(tmpdir(), 'c4-g1-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const report: Record<string, unknown> = {};
test.after(() => {
  if (process.env.C4_GOLDEN_REPORT) writeFileSync(process.env.C4_GOLDEN_REPORT, JSON.stringify(report, null, 2) + '\n');
});

for (const kind of ['production', 'probe'] as const) {
  test(`golden G1 (${kind} bin/pf): every config/init/listing run passes, or waits for its verb lane`, { timeout: 600_000 }, async () => {
    const work = join(dir, kind);
    mkdirSync(work, { recursive: true });
    const bin = join(work, 'pf');
    if (kind === 'production') build(pkg, bin);
    else probeBuild(work, bin);
    const golden = allowedGolden(work);
    const groups = loadGroups();
    const rep = await replaySuite({ pf: `${process.execPath} ${bin}`, golden: golden.dir, groups: [...G1_GROUPS, ...MORE_GROUPS], cut: true, runTimeoutMs: 30_000, jobs: 4 });
    const { byGroup, fails, runs } = judge(rep, groups, kind === 'probe');
    report[kind] = { rewritten: { lockEntries: golden.lockEntries, texts: golden.texts }, byGroup, runs };
    assert.equal(fails.length, 0, fails.slice(0, 8).join('\n\n'));
    const pass = Object.values(byGroup).reduce((n, c) => n + c.pass, 0);
    assert.ok(pass >= (kind === 'production' ? 40 : 60), JSON.stringify(byGroup));
  });
}
