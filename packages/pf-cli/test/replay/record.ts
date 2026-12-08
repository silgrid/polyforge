// record.ts — re-records the cli-unit recording from a pf under test (polyforge#286 dev.30 GATE30; the Go
// recorder, internal/polyforge/cli/record_test.go, went with the Go pf).
//
//   node packages/pf-cli/test/replay/record.ts --pf '<command>' [--golden DIR] [--only T[,T...]] [--match RE]
//        [--drop FILE] [--label TEXT] [--jobs N] [--timeout MS] [--dry-run]
//
// Every recorded test is replayed exactly as run.ts replays it (the same layout, trees, environ and fake
// engines) and its file is rewritten where the pf under test differs from it: a run's exit, stdout, stderr and
// own writes (tree_after / tree_after_gone, and the config files it could read) become what the pf did; its
// requests become the ones it made — a recorded request it never made goes, one nothing matched stays with the
// engine's answer (599 REPLAY-UNRECORDED), a request whose headers differ takes the headers sent. What the replay
// already judges alike stays byte for byte, so a re-record's diff is the behaviour change and nothing else. A run
// the replay does not judge (known.ts) keeps its recording. The trees a run leaves feed the next run of its test,
// as they did on the recording machine.
//
// --drop FILE names runs to delete, one <Test>#<run> per line (a # at the line's start or after a space starts a
// comment): what the test changed in the trees before and during a deleted run folds into the next kept run of the
// test; a test left with no run and no run-0 request loses its file and its groups.json entry (a group left empty
// goes too). Each rewritten recording gets <Test>.meta.json beside it, what it was recorded from (--label: how the
// pf under test was built; default "this tree's pf"; no absolute path, a path under the tree stays relative, any
// other becomes <path>); a deleted one loses it. MANIFEST.json is never rewritten:
// per-test provenance keeps lanes that re-record different tests out of each other's way.
// Exit 0 = recorded; 1 = some run could not be recorded (timed out, killed, not started); 2 = bad usage.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename, join } from 'node:path';
import { compareStream } from './compare.ts';
import type { SeenRequest } from './engine.ts';
import { loadGoldenDir, parseGolden, type GoldenTest, type ReqRec, type RunRec, type TreeEntry } from './golden.ts';
import { factsFor } from './known.ts';
import { replayTest, type OnRun, type ReplayOptions } from './replay.ts';
import { GOLDEN_DIR, REPO_ROOT, SelectionError, selectTests } from './suite.ts';
import { applyAfterDelta, applyTreeDelta, inTrees, recordWrites } from './tree.ts';

const USAGE = `usage: node packages/pf-cli/test/replay/record.ts --pf '<command>' [--golden DIR] [--only T[,T...]] [--match RE]
       [--drop FILE] [--label TEXT] [--jobs N] [--timeout MS] [--dry-run]`;

interface Options {
  pf: string;
  golden: string;
  only: string[];
  match?: RegExp;
  drop?: string;
  label?: string;
  jobs: number;
  timeoutMs: number;
  dryRun: boolean;
}

function parse(argv: string[]): Options | string {
  const o: Options = { pf: '', golden: GOLDEN_DIR, only: [], jobs: Math.min(8, cpus().length), timeoutMs: 30_000, dryRun: false };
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
      case '--golden':
        o.golden = val();
        break;
      case '--only':
        o.only.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
        break;
      case '--match':
        o.match = new RegExp(val());
        break;
      case '--drop':
        o.drop = val();
        break;
      case '--label':
        o.label = val();
        break;
      case '--jobs':
        o.jobs = Number(val());
        break;
      case '--timeout':
        o.timeoutMs = Number(val());
        break;
      case '--dry-run':
        o.dryRun = true;
        break;
      case '-h':
      case '--help':
        return USAGE;
      default:
        return `unknown argument ${a}\n${USAGE}`;
    }
  }
  if (!o.pf) return `--pf is required\n${USAGE}`;
  return o;
}

/** A recording line as Go's recorder wrote it: object keys sorted at every level. */
export function recordLine(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

type Rec = (RunRec | ReqRec) & Record<string, unknown>;

/** One line of a recording file: its text as it stands, the event it holds, and its replacement (if any). */
interface Line {
  text: string;
  ev: Rec;
  next?: Rec;
}

/** A tree delta (what changed: entries set, paths removed), composable. */
interface Delta {
  set: Map<string, TreeEntry>;
  gone: Set<string>;
}

function compose(acc: Delta, set: Record<string, TreeEntry> | undefined, gone: readonly string[] | undefined): void {
  for (const p of gone ?? []) {
    acc.set.delete(p);
    acc.gone.add(p);
  }
  for (const [p, e] of Object.entries(set ?? {})) {
    acc.set.set(p, e);
    acc.gone.delete(p);
  }
}

/**
 * The runs of a recording with the named ones deleted: a deleted run's tree changes (the test's before it, the
 * run's own) fold into the next kept run's tree / tree_gone, and its requests go with it.
 */
export function dropRuns(lines: Line[], drop: ReadonlySet<number>): Line[] {
  if (drop.size === 0) return lines;
  const runs = lines.filter((l) => l.ev.kind === 'run').sort((a, b) => (a.ev.run as number) - (b.ev.run as number));
  let pending: Delta | null = null;
  for (const l of runs) {
    const r = l.ev as RunRec;
    if (drop.has(r.run)) {
      pending ??= { set: new Map(), gone: new Set() };
      compose(pending, r.tree, r.tree_gone);
      compose(pending, r.tree_after, r.tree_after_gone);
      continue;
    }
    if (pending === null) continue;
    compose(pending, r.tree, r.tree_gone);
    const next = { ...r } as RunRec & Record<string, unknown>;
    next.tree = Object.fromEntries([...pending.set].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    if (pending.gone.size > 0) next.tree_gone = [...pending.gone].sort();
    else delete next.tree_gone;
    l.next = next;
    l.ev = next;
    pending = null;
  }
  return lines.filter((l) => !drop.has(l.ev.run as number));
}

/** The text of the lines, each kept as it stands unless replaced. */
function render(lines: readonly Line[]): string {
  return lines.map((l) => (l.next !== undefined ? recordLine(l.next) : l.text)).join('\n') + '\n';
}

/**
 * The config files a run could read (record_test.go recorded them after the run) as the trees hold them after
 * it: a changed text is taken, a file gone from the trees is dropped (paths outside the trees stay). Answers the
 * same object when nothing changed.
 */
function filesAfter(files: Record<string, string>, tree: ReadonlyMap<string, TreeEntry>): Record<string, string> {
  let out = files;
  for (const [p, c] of Object.entries(files)) {
    const e = tree.get(p);
    if (e?.t === 'f' && e.c !== undefined) {
      if (compareStream('content', c, e.c) === null) continue;
      out = { ...out, [p]: e.c };
    } else if (e === undefined && inTrees(p)) {
      out = { ...out };
      delete out[p];
    }
  }
  return out;
}

/** What re-recording one test did. */
interface TestOutcome {
  name: string;
  /** The new file text, or null when the test has nothing left to record (the file goes). */
  text: string | null;
  changed: number[];
  dropped: number[];
  requestsAdded: number;
  requestsDropped: number;
  errors: string[];
}

/** The fields of a run's recording that hold what the pf did. */
const OUTCOME_FIELDS = ['exit', 'stdout', 'stderr', 'tree_after', 'tree_after_gone', 'files'] as const;

/** Re-records one test (its recording file's text) against the pf under test. */
export async function recordTest(name: string, text: string, drop: ReadonlySet<number>, opt: ReplayOptions): Promise<TestOutcome> {
  const parsed: Line[] = text
    .split('\n')
    .filter((t) => t.trim() !== '')
    .map((t) => ({ text: t, ev: JSON.parse(t) as Rec }));
  const present = new Set(parsed.filter((l) => l.ev.kind === 'run').map((l) => l.ev.run as number));
  const dropped = [...drop].filter((n) => present.has(n)).sort((a, b) => a - b);
  const lines = dropRuns(parsed, new Set(dropped));
  const out: TestOutcome = { name, text: null, changed: [], dropped, requestsAdded: 0, requestsDropped: 0, errors: [] };
  const runLines = new Map<number, Line>();
  for (const l of lines) if (l.ev.kind === 'run') runLines.set(l.ev.run as number, l);
  if (runLines.size === 0 && !lines.some((l) => l.ev.kind !== 'run')) return out;

  const g: GoldenTest = parseGolden(name, `${name}.jsonl`, lines.map((l) => recordLine(l.ev)).join('\n'));
  const headerPatch = new Map<number, Record<string, string>>();
  const reqGone = new Set<number>();
  const added = new Map<number, SeenRequest[]>();
  const onRun: OnRun = (run, result, observed, before) => {
    if (result.status === 'pass') return undefined;
    const broken = result.problems.filter((p) => /^(timed out after|killed by|spawn: )/.test(p));
    if (broken.length > 0) {
      out.errors.push(`${name} run ${run.run}: ${broken.join('; ')}`);
      return undefined;
    }
    const next = structuredClone(run) as RunRec & Record<string, unknown>;
    if (observed.exit !== run.exit) next.exit = observed.exit;
    if (compareStream('stdout', run.stdout, observed.stdout) !== null) next.stdout = observed.stdout;
    if (compareStream('stderr', run.stderr, observed.stderr) !== null) next.stderr = observed.stderr;
    if (observed.after !== undefined) {
      const w = recordWrites(before, run, observed.after, observed.made);
      next.tree_after = w.tree_after;
      if (w.tree_after_gone.length > 0) next.tree_after_gone = w.tree_after_gone;
      else delete next.tree_after_gone;
    }
    for (const s of observed.requests) {
      if (s.seq === null) added.set(run.run, [...(added.get(run.run) ?? []), s]);
      else if (s.headerProblem !== null) headerPatch.set(s.seq, s.headers);
    }
    for (const r of observed.unmade) reqGone.add(r.seq);
    const line = runLines.get(run.run) as Line;
    line.next = next;
    line.ev = next;
    return next;
  };
  const facts = factsFor(name);
  if (facts.unreplayable === undefined && g.runs.length > 0) await replayTest(g, opt, facts, onRun);
  // every run's config files as the trees hold them after it: a run before it may have been re-recorded
  const tree = new Map<string, TreeEntry>();
  for (const n of [...runLines.keys()].sort((a, b) => a - b)) {
    const line = runLines.get(n) as Line;
    const run = line.ev as RunRec;
    applyTreeDelta(tree, run);
    applyAfterDelta(tree, run);
    const files = filesAfter(run.files, tree);
    if (files !== run.files) {
      line.next = { ...line.ev, files } as Rec;
      line.ev = line.next;
    }
  }

  let seq = Math.max(0, ...lines.map((l) => (l.ev.seq as number) ?? 0));
  const final: Line[] = [];
  for (const l of lines) {
    if (l.ev.kind !== 'run') {
      const r = l.ev as ReqRec;
      if (reqGone.has(r.seq)) {
        out.requestsDropped++;
        continue;
      }
      const h = headerPatch.get(r.seq);
      if (h !== undefined) l.next = { ...l.ev, headers: h } as Rec;
      final.push(l);
      continue;
    }
    const run = l.ev as RunRec;
    for (const s of added.get(run.run) ?? []) {
      const ev = {
        body: s.body,
        headers: s.headers,
        kind: s.path.startsWith('/aihub/') ? 'hub' : 'daemon',
        method: s.method,
        path: s.path,
        response: s.response,
        response_headers: s.responseHeaders,
        run: run.run,
        seq: ++seq,
        ...(s.socket !== undefined ? { socket: s.socket } : {}),
        status: s.status,
        test: run.test,
      } as unknown as Rec;
      final.push({ text: '', ev, next: ev });
      out.requestsAdded++;
    }
    final.push(l);
  }
  for (const l of final) {
    if (l.next === undefined || l.ev.kind !== 'run' || l.text === '') continue;
    const was = JSON.parse(l.text) as Rec;
    if (recordLine(was) === recordLine(l.next)) {
      l.next = undefined;
      continue;
    }
    if (OUTCOME_FIELDS.some((f) => recordLine(was[f] ?? null) !== recordLine(l.next?.[f] ?? null))) out.changed.push(l.ev.run as number);
  }
  out.text = render(final);
  return out;
}

/** The runs --drop names, by test. */
function readDrops(file: string): Map<string, Set<number>> {
  const m = new Map<string, Set<number>>();
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/(?:^|\s)#.*$/, '').trim();
    if (line === '') continue;
    const at = /^([A-Za-z0-9_]+)#(\d+)$/.exec(line);
    if (!at) throw new Error(`--drop ${file}: not <Test>#<run>: ${JSON.stringify(raw)}`);
    const set = m.get(at[1] as string) ?? new Set<number>();
    set.add(Number(at[2]));
    m.set(at[1] as string, set);
  }
  return m;
}

// The meta is committed: a machine's directories in it leak and make lanes' records differ.
function neutralPaths(s: string): string {
  return s.split(REPO_ROOT + '/').join('').replace(/(^|[\s'"=:,(])\/[^\s'"]*/g, '$1<path>');
}

function git(...args: string[]): string {
  const r = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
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
  let drops: Map<string, Set<number>>;
  let tests: GoldenTest[];
  try {
    drops = opt.drop !== undefined ? readDrops(opt.drop) : new Map();
    const all = loadGoldenDir(opt.golden);
    const unknown = [...drops.keys()].filter((n) => !all.some((g) => g.name === n));
    if (unknown.length > 0) throw new SelectionError(`--drop names tests with no recording: ${unknown.join(', ')}`);
    tests = selectTests(all, { only: opt.only, match: opt.match });
  } catch (err) {
    process.stderr.write(`record: ${(err as Error).message}\n`);
    return 2;
  }
  const ropt: ReplayOptions = { pf: opt.pf, repo: REPO_ROOT, hostPath: process.env.PATH ?? '', runTimeoutMs: opt.timeoutMs };
  const outcomes: TestOutcome[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const g = tests[next++];
      if (g === undefined) return;
      const o = await recordTest(g.name, readFileSync(g.file, 'utf8'), drops.get(g.name) ?? new Set(), ropt);
      outcomes.push(o);
      if (o.changed.length + o.dropped.length + o.requestsAdded + o.requestsDropped > 0 || o.text === null || o.errors.length > 0) {
        const what = o.text === null ? 'file deleted' : `runs re-recorded [${o.changed.join(',')}], dropped [${o.dropped.join(',')}], requests +${o.requestsAdded} -${o.requestsDropped}`;
        process.stdout.write(`${o.errors.length > 0 ? 'ERROR' : 'RECORD'} ${g.name}: ${what}${o.errors.map((e) => '\n  ' + e).join('')}\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opt.jobs, tests.length)) }, worker));
  const errors = outcomes.flatMap((x) => x.errors);
  const gone = outcomes.filter((x) => x.text === null).map((x) => x.name);
  if (!opt.dryRun && errors.length === 0) {
    const commit = git('rev-parse', 'HEAD');
    const meta = {
      commit,
      describe: git('describe', '--tags', '--always', commit),
      pf_under_test: neutralPaths(opt.label ?? "this tree's pf"),
      command: neutralPaths(`node packages/pf-cli/test/replay/record.ts --pf '<pf>'${opt.drop !== undefined ? ' --drop <file>' : ''}${opt.only.length ? ' --only ' + opt.only.join(',') : ''}${opt.match ? ' --match ' + opt.match.source.replaceAll('\\/', '/') : ''}`),
      recorded_at: new Date().toISOString(),
    };
    for (const x of outcomes) {
      const file = join(opt.golden, `${x.name}.jsonl`);
      const metaFile = join(opt.golden, `${x.name}.meta.json`);
      if (x.text === null) {
        rmSync(file);
        if (existsSync(metaFile)) rmSync(metaFile);
      } else if (x.text !== readFileSync(file, 'utf8')) {
        writeFileSync(file, x.text);
        writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
      }
    }
    if (gone.length > 0 && opt.golden === GOLDEN_DIR) {
      const path = join(import.meta.dirname, 'groups.json');
      const groups = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string[]>;
      for (const k of Object.keys(groups)) {
        groups[k] = (groups[k] as string[]).filter((n) => !gone.includes(n));
        if (groups[k].length === 0) delete groups[k];
      }
      writeFileSync(path, JSON.stringify(groups, null, 1) + '\n');
    }
  }
  const changed = outcomes.reduce((n, x) => n + x.changed.length, 0);
  const dropped = outcomes.reduce((n, x) => n + x.dropped.length, 0);
  process.stdout.write(
    `cli-unit record against ${opt.pf}: ${outcomes.length} test(s), runs re-recorded ${changed}, dropped ${dropped}, files deleted ${gone.length}, ` +
      `requests +${outcomes.reduce((n, x) => n + x.requestsAdded, 0)} -${outcomes.reduce((n, x) => n + x.requestsDropped, 0)}, errors ${errors.length}` +
      `${opt.dryRun ? ' (dry run: nothing written)' : errors.length > 0 ? ' (nothing written)' : ''}\n`,
  );
  return errors.length === 0 ? 0 : 1;
}

if (basename(process.argv[1] ?? '') === 'record.ts') {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`record: ${(err as Error).stack ?? String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
