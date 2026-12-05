// run.ts — the cli-unit replay's command line (polyforge#286 dev.29 CR, plan-test R2 → G1).
//
//   node packages/pf-cli/test/replay/run.ts --pf '<command>' [--only T[,T...]] [--group G[,G...]] [--match RE] [--report FILE]
//        [--golden DIR] [--jobs N] [--timeout MS] [--restore chain|post] [--all] [--keep] [--verbose]
//
// Every run is held to the recording strictly (since dev.30 the recording is the TS pf's own: record.ts); a run
// the replay cannot reproduce (known.ts) is skipped with its reason, --all replays those too.
//
// <command> is a shell command the recorded argv is appended to (`sh -c '<command> "$@"'`), e.g. a pf bundle
// (`node <dir>/pf`) or `node --conditions=source packages/pf-cli/bin/pf.ts`; a bare first word is resolved on PATH.
// Exit 0 = every replayed test passed; 1 = some failed; 2 = bad usage.

import { writeFileSync } from 'node:fs';
import { describeFailure, replaySuite, SelectionError, type SuiteOptions } from './suite.ts';

const USAGE = `usage: node packages/pf-cli/test/replay/run.ts --pf '<command>' [--only T[,T...]] [--group G[,G...]] [--match RE]
       [--report FILE] [--golden DIR] [--jobs N] [--timeout MS] [--restore chain|post] [--all] [--keep] [--verbose]`;

type CliOptions = SuiteOptions & { report?: string; verbose?: boolean };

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
  opt.onResult = (r) => {
    if (r.status === 'fail') process.stdout.write(describeFailure(r) + '\n');
    else if (opt.verbose) process.stdout.write(`${r.status.toUpperCase()} ${r.name}${r.reason ? ' — ' + r.reason : ''}${r.notes.length ? ' (' + r.notes.join('; ') + ')' : ''}\n`);
  };
  let rep: Awaited<ReturnType<typeof replaySuite>>;
  try {
    rep = await replaySuite(opt);
  } catch (err) {
    if (!(err instanceof SelectionError)) throw err;
    process.stderr.write(`replay: ${err.message}\n`);
    return 2;
  }
  if (opt.report) writeFileSync(opt.report, JSON.stringify(rep, null, 2) + '\n');
  const t = rep.totals;
  process.stdout.write(
    `cli-unit replay (${rep.recordedAt}) against ${rep.pf}: tests pass ${t.pass}, fail ${t.fail}, unreplayable ${t.unreplayable} of ${t.tests}; ` +
      `runs pass ${t.runsPass}, fail ${t.runsFail}, skipped ${t.runsSkipped} of ${t.runs}\n`,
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
