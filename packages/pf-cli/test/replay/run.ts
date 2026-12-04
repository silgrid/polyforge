// run.ts — the cli-unit replay's command line (polyforge#286 dev.29 CR, plan-test R2 → G1).
//
//   node packages/pf-cli/test/replay/run.ts --pf '<command>' [--only T[,T...]] [--group G[,G...]] [--match RE] [--report FILE]
//        [--golden DIR] [--jobs N] [--timeout MS] [--restore chain|post] [--cut] [--allowed] [--all] [--keep] [--verbose]
//
// --allowed replays over a copy of the recording with conformance/allowed-diffs.json's rewrites applied and
// counts a failing run its accept patterns cover as allowed (the TS pf's registered differences, CDEDUP).
//
// <command> is a shell command the recorded argv is appended to (`sh -c '<command> "$@"'`), e.g. a Go pf
// binary or `node --conditions=source packages/pf-cli/bin/pf.ts`; a bare first word is resolved on PATH.
// Exit 0 = every replayed test passed; 1 = some failed; 2 = bad usage.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptedBy, allowedGolden } from './allowed.ts';
import { describeFailure, replaySuite, SelectionError, type SuiteOptions } from './suite.ts';

const USAGE = `usage: node packages/pf-cli/test/replay/run.ts --pf '<command>' [--only T[,T...]] [--group G[,G...]] [--match RE]
       [--report FILE] [--golden DIR] [--jobs N] [--timeout MS] [--restore chain|post] [--cut] [--allowed] [--all] [--keep] [--verbose]`;

type CliOptions = SuiteOptions & { report?: string; verbose?: boolean; allowed?: boolean };

function parse(argv: string[]): CliOptions | string {
  const o: CliOptions = { pf: '', runTimeoutMs: 30_000 };
  const only: string[] = [];
  const groups: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const val = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--pf':
        o.pf = val();
        break;
      case '--only':
        only.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case '--group':
        groups.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case '--match':
        o.match = new RegExp(val());
        break;
      case '--report':
        o.report = val();
        break;
      case '--golden':
        o.golden = val();
        break;
      case '--jobs':
        o.jobs = Number(val());
        break;
      case '--timeout':
        o.runTimeoutMs = Number(val());
        break;
      case '--restore': {
        const v = val();
        if (v !== 'chain' && v !== 'post') return `--restore: want chain or post, got ${v}`;
        o.restore = v;
        break;
      }
      case '--cut':
        o.cut = true;
        break;
      case '--allowed':
        o.allowed = true;
        break;
      case '--all':
        o.all = true;
        break;
      case '--keep':
        o.keep = true;
        break;
      case '--verbose':
        o.verbose = true;
        break;
      case '-h':
      case '--help':
        return USAGE;
      default:
        return `unknown argument ${a}\n${USAGE}`;
    }
  }
  if (!o.pf) return `--pf is required\n${USAGE}`;
  if (only.length) o.only = only;
  if (groups.length) o.groups = groups;
  return o;
}

async function main(): Promise<number> {
  let o: ReturnType<typeof parse>;
  try {
    o = parse(process.argv.slice(2));
  } catch (err) {
    o = (err as Error).message;
  }
  if (typeof o === 'string') {
    process.stderr.write(o + '\n');
    return o === USAGE ? 0 : 2;
  }
  const opt = o;
  // --allowed: a failing run every problem of which a registered difference accepts is allowed, not failed
  const allowedRun = (test: string, r: { status: string; run: number; problems: string[] }): string | null =>
    opt.allowed && r.status === 'fail' ? (acceptedBy(test, r.run, r.problems)?.id ?? null) : null;
  opt.onResult = (r) => {
    const failing = r.runs.filter((x) => x.status === 'fail' && allowedRun(r.name, x) === null);
    if (r.status === 'fail' && failing.length > 0) process.stdout.write(describeFailure({ ...r, runs: failing }) + '\n');
    else if (opt.verbose) process.stdout.write(`${r.status === 'fail' ? 'ALLOWED' : r.status.toUpperCase()} ${r.name}${r.reason ? ' — ' + r.reason : ''}${r.notes.length ? ' (' + r.notes.join('; ') + ')' : ''}\n`);
  };
  let tmp = '';
  if (opt.allowed) {
    tmp = mkdtempSync(join(tmpdir(), 'cr-allowed-'));
    opt.golden = allowedGolden(tmp, opt.golden).dir;
  }
  let rep: Awaited<ReturnType<typeof replaySuite>>;
  try {
    rep = await replaySuite(opt);
  } catch (err) {
    if (!(err instanceof SelectionError)) throw err;
    process.stderr.write(`replay: ${err.message}\n`);
    return 2;
  } finally {
    if (tmp !== '') rmSync(tmp, { recursive: true, force: true });
  }
  let allowed = 0;
  if (opt.allowed) {
    for (const t of rep.tests) {
      for (const r of t.runs) {
        const id = allowedRun(t.name, r);
        if (id === null) continue;
        (r as { status: string }).status = 'allowed';
        r.problems = [`allowed: ${id}`, ...r.problems];
        allowed++;
      }
      if (t.status === 'fail' && !t.runs.some((r) => r.status === 'fail')) (t as { status: string }).status = 'pass';
    }
    const tests = rep.tests;
    rep.totals.pass = tests.filter((x) => x.status === 'pass').length;
    rep.totals.fail = tests.filter((x) => x.status === 'fail').length;
    rep.totals.runsFail -= allowed;
  }
  if (opt.report) writeFileSync(opt.report, JSON.stringify(rep, null, 2) + '\n');
  const t = rep.totals;
  process.stdout.write(
    `cli-unit replay (${rep.recordedAt}) against ${rep.pf}: tests pass ${t.pass}, fail ${t.fail}, unreplayable ${t.unreplayable} of ${t.tests}; ` +
      `runs pass ${t.runsPass}, fail ${t.runsFail}, ${opt.allowed ? `allowed ${allowed}, ` : ''}skipped ${t.runsSkipped} of ${t.runs}\n`,
  );
  return t.fail === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`replay: ${(err as Error).stack ?? String(err)}\n`);
    process.exitCode = 2;
  },
);
