// replay.ts — replays one recorded Go test's pf runs against a pf under test.
//
// Per test: a base dir from mkdtemp holds everything — T (the private TMPDIR, <tmp>; a run's t.TempDir
// <tmp>/<NNN> is T/s<k>/<NNN>, k numbering the Go (sub)test names), H (testenv.Main's process home), cwd (the
// recorder's working directory <repo>/internal/polyforge/cli) and the /tmp/<prefix>-<n> dirs a test made.
// Per run, in order: sync the test-built dirs to exactly its recorded tree (tree.ts), whatever an earlier run
// left; set its recorded environ and working directory; serve its recorded requests, each socket (every one the
// tree holds, too) by its own engine; run `<pf> <argv>` with an empty stdin; compare exit, stdout and stderr, and
// check the trees read back against the recorded tree after the run (the run's own writes).

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { compareStream } from './compare.ts';
import { FakeEngine, type SeenRequest } from './engine.ts';
import type { GoldenTest, ReqRec, RunRec, TreeEntry } from './golden.ts';
import { applyAfterDelta, applyTreeDelta, checkWrites, readBack, syncTree, treeSockets } from './tree.ts';
import { fill, norm, stampsIn, type Layout } from './normalize.ts';

/** How the replay runs. */
export interface ReplayOptions {
  /** The pf under test: a shell command the run's argv is appended to (`sh -c '<pf> "$@"'`). */
  pf: string;
  /** The module root (<repo>). */
  repo: string;
  /** The host PATH (<PATH>). */
  hostPath: string;
  /** One pf run's time limit. */
  runTimeoutMs: number;
  /** Keep the base dir (debugging). */
  keep?: boolean;
  /** Where the base dir goes (default /tmp when present: unix socket paths stay short). */
  tmpBase?: string;
}

/** Why a run is not judged; exec = still run it, so the state it leaves reaches the runs after it. */
export interface Skip {
  why: string;
  exec: boolean;
}

/** What is known about a test ahead of the replay (known.ts). */
export interface TestFacts {
  /** The test cannot be replayed at all (the reason is reported). */
  unreplayable?: string;
  /** Runs that cannot be replayed, by run number; the others still count. */
  skipRuns?: ReadonlyMap<number, Skip>;
  /** A rule naming why a run cannot be replayed (undefined = it can). */
  skipRule?: (run: RunRec) => Skip | undefined;
}

export type RunStatus = 'pass' | 'fail' | 'skipped';

export interface RunResult {
  run: number;
  test: string;
  argv: string[];
  status: RunStatus;
  problems: string[];
  reason?: string;
  ms?: number;
}

export type TestStatus = 'pass' | 'fail' | 'unreplayable';

/** What one executed run did, in the recording's spelling (record.ts re-records from it). */
export interface Observed {
  exit: number;
  /** stdout and stderr normalized as the recording spells them. */
  stdout: string;
  stderr: string;
  /** The trees read back after the run. */
  after: Map<string, TreeEntry>;
  /** Dirs the replay itself made for the run (not its writes). */
  made: string[];
  /** Every request the run made of the fake engines, matched or not. */
  requests: SeenRequest[];
  /** The recorded requests the run never made. */
  unmade: ReqRec[];
}

/**
 * Called after each executed run that is judged (record.ts): before = the tree the run started from. The record
 * it answers stands for the run from then on — the tree after it folds that record's writes; undefined keeps the
 * recorded run.
 */
export type OnRun = (run: RunRec, result: RunResult, observed: Observed, before: ReadonlyMap<string, TreeEntry>) => RunRec | undefined;

export interface TestResult {
  name: string;
  status: TestStatus;
  reason?: string;
  runs: RunResult[];
  /** Facts the report carries (run-0 requests ignored, runs skipped). */
  notes: string[];
  ms: number;
}

/** The recorder's working directory (go test runs a package in its source dir). */
const RECORDED_CWD = '<repo>/internal/polyforge/cli';

/** Resolves a bare command word of the pf command against the host PATH (a run may set PATH itself). */
export function resolvePf(pf: string, hostPath: string): string {
  const m = /^(\s*)([^\s'"]+)(.*)$/s.exec(pf);
  if (!m || (m[2] as string).includes('/')) return pf;
  for (const dir of hostPath.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, m[2] as string);
    try {
      accessSync(p, constants.X_OK);
      return `${m[1]}${p}${m[3]}`;
    } catch {
      // next dir
    }
  }
  return pf;
}

/** Replays one test. */
export async function replayTest(g: GoldenTest, opt: ReplayOptions, facts: TestFacts = {}, onRun?: OnRun): Promise<TestResult> {
  const started = Date.now();
  const notes: string[] = [];
  if (facts.unreplayable) {
    const why = facts.unreplayable;
    const runs = g.runs.map((r): RunResult => ({ run: r.run, test: r.test, argv: r.argv, status: 'skipped', problems: [], reason: why }));
    return { name: g.name, status: 'unreplayable', reason: why, runs, notes, ms: 0 };
  }
  if (g.runs.length === 0) {
    return {
      name: g.name,
      status: 'unreplayable',
      reason: `no pf run: the test drives a client directly (${g.orphans.length} run-0 request(s))`,
      runs: [],
      notes,
      ms: 0,
    };
  }
  if (g.orphans.length > 0) notes.push(`${g.orphans.length} run-0 request(s) (a client driven directly) not replayed`);
  const base = mkdtempSync(join(opt.tmpBase ?? (existsSync('/tmp') ? '/tmp' : tmpdir()), 'cr-rp-'));
  const runs: RunResult[] = [];
  try {
    const T = join(base, 'T');
    const H = join(base, 'H');
    const cwd = join(base, 'cwd');
    for (const d of [T, cwd, join(H, 'run'), join(H, 'tmux')]) mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(H, '.gitconfig'), '[user]\n\tname = pf-test\n\temail = pf-test@invalid\n', { mode: 0o600 });
    const now = new Date();
    let randN = 0;
    const subIndex = new Map<string, number>();
    const L0 = {
      hostPath: opt.hostPath,
      repo: opt.repo,
      tmpRoot: T,
      procHome: H,
      randDirs: new Map<string, string>(),
      makeRandDir: (prefix: string) => {
        const d = join(base, `X${++randN}-${prefix}`);
        mkdirSync(d, { recursive: true, mode: 0o700 });
        return d;
      },
      nowISO: now.toISOString(),
      now,
    };
    const pf = resolvePf(opt.pf, opt.hostPath);
    const tree = new Map<string, TreeEntry>();
    for (const run of g.runs) {
      // every run's delta folds in, a skipped run's too: the next run's tree builds on it
      applyTreeDelta(tree, run);
      const skip = facts.skipRuns?.get(run.run) ?? facts.skipRule?.(run);
      let k = subIndex.get(run.test);
      if (k === undefined) {
        k = subIndex.size;
        subIndex.set(run.test, k);
      }
      const L: Layout = { ...L0, nnnRoot: join(T, `s${k}`) };
      let now: RunRec = run;
      if (skip === undefined || skip.exec) {
        const before = onRun !== undefined && skip === undefined ? new Map(tree) : undefined;
        const { result: r, observed } = await replayRun(run, g.requests.get(run.run) ?? [], L, cwd, pf, opt, tree);
        runs.push(skip === undefined ? r : { ...r, status: 'skipped', problems: [], reason: skip.why });
        if (before !== undefined) now = onRun?.(run, r, observed, before) ?? run;
      } else {
        runs.push({ run: run.run, test: run.test, argv: run.argv, status: 'skipped', problems: [], reason: skip.why });
      }
      applyAfterDelta(tree, now);
    }
  } finally {
    if (!opt.keep) rmSync(base, { recursive: true, force: true });
    else notes.push(`kept ${base}`);
  }
  const failed = runs.some((r) => r.status === 'fail');
  const skipped = runs.filter((r) => r.status === 'skipped').length;
  if (skipped > 0) notes.push(`${skipped} of ${runs.length} run(s) skipped`);
  if (skipped === runs.length) {
    return { name: g.name, status: 'unreplayable', reason: 'every run is skipped: ' + [...new Set(runs.map((r) => r.reason))].join('; '), runs, notes, ms: Date.now() - started };
  }
  return { name: g.name, status: failed ? 'fail' : 'pass', runs, notes, ms: Date.now() - started };
}

/** testenv.Main's process environment, as the replay lays it out (H is its process home). */
function processEnv(L: Layout, opt: ReplayOptions): Record<string, string> {
  const env: Record<string, string> = {
    PATH: opt.hostPath,
    XDG_DATA_HOME: join(L.procHome, '.local', 'share'),
    XDG_STATE_HOME: join(L.procHome, '.local', 'state'),
    XDG_CACHE_HOME: join(L.procHome, '.cache'),
    XDG_RUNTIME_DIR: join(L.procHome, 'run'),
    POLYFORGE_DATA_DIR: join(L.procHome, '.local', 'share', 'polyforge'),
    TMUX_TMPDIR: join(L.procHome, 'tmux'),
    TMPDIR: L.tmpRoot,
    GIT_CONFIG_GLOBAL: join(L.procHome, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  if (process.env.TZ !== undefined) env.TZ = process.env.TZ;
  return env;
}

async function replayRun(
  run: RunRec,
  reqs: readonly ReqRec[],
  L: Layout,
  cwd: string,
  pf: string,
  opt: ReplayOptions,
  tree: ReadonlyMap<string, TreeEntry>,
): Promise<{ result: RunResult; observed: Observed }> {
  const t0 = Date.now();
  const problems: string[] = [];
  const treeText: string[] = [];
  for (const e of tree.values()) if (e.c !== undefined) treeText.push(e.c);
  const recordedInputs = [
    ...run.argv,
    ...Object.values(run.env),
    ...Object.values(run.environ),
    ...Object.keys(run.files),
    ...Object.values(run.files),
    ...treeText,
    ...reqs.map((r) => r.response),
  ];
  const env = processEnv(L, opt);
  for (const [k, v] of Object.entries(run.environ)) env[k] = fill(v, L);
  let runCwd = cwd;
  const made: string[] = [];
  syncTree(tree, L);
  if (run.cwd !== RECORDED_CWD) {
    runCwd = fill(run.cwd, L);
    // a dir only the CLI's cwd seam named (the recording has none): the replay makes it to run in
    if (!existsSync(runCwd)) made.push(run.cwd);
    mkdirSync(runCwd, { recursive: true, mode: 0o700 });
  }

  const keep = stampsIn(recordedInputs);
  const normalize = (s: string) => norm(s.split(cwd).join(RECORDED_CWD), L, keep);
  const fillCwd = (s: string) => fill(s, L).split(fill(RECORDED_CWD, L)).join(cwd);
  const io = { fill: fillCwd, norm: normalize };
  const engines: FakeEngine[] = [];
  // one engine per recorded socket: the run's requests to it, and every socket of the tree (a fake that was
  // listening; the run must not call it unrecorded)
  const bySock = new Map<string, ReqRec[]>(treeSockets(tree).map((s) => [s, []]));
  for (const r of reqs) bySock.set(r.socket, [...(bySock.get(r.socket) ?? []), r]);
  for (const [socket, list] of bySock) {
    const path = fill(socket, L);
    const engine = new FakeEngine(list, io, socket);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
    await engine.listen(path);
    engines.push(engine);
  }
  let out: Exec;
  try {
    out = await execPf(pf, run.argv.map((a) => fillCwd(a)), env, runCwd, opt.runTimeoutMs);
  } finally {
    await Promise.all(engines.map((e) => e.close()));
  }
  for (const e of engines) problems.push(...e.problems);
  if (out.timedOut) problems.push(`timed out after ${opt.runTimeoutMs} ms (killed)`);
  if (out.signal) problems.push(`killed by ${out.signal}`);
  if (out.error) problems.push(`spawn: ${out.error}`);
  if (out.exit !== run.exit) problems.push(`exit: want ${run.exit}, got ${out.exit}`);
  const recordedAfter = new Map(tree);
  applyAfterDelta(recordedAfter, run);
  const after = readBack(recordedAfter, L, keep);
  problems.push(...checkWrites(recordedAfter, L, keep, made, after));
  const observed: Observed = {
    exit: out.exit,
    stdout: normalize(out.stdout),
    stderr: normalize(out.stderr),
    after,
    made,
    requests: engines.flatMap((e) => e.seen),
    unmade: engines.flatMap((e) => [...e.unanswered()]),
  };
  const so = compareStream('stdout', run.stdout, observed.stdout);
  if (so) problems.push(so);
  const se = compareStream('stderr', run.stderr, observed.stderr);
  if (se) problems.push(se);
  const result: RunResult = { run: run.run, test: run.test, argv: run.argv, status: problems.length ? 'fail' : 'pass', problems, ms: Date.now() - t0 };
  return { result, observed };
}

interface Exec {
  exit: number;
  stdout: string;
  stderr: string;
  signal?: string;
  timedOut?: boolean;
  error?: string;
}

/** Runs `<pf> <argv>` under sh in its own process group, stdin empty; kills the group on timeout. */
function execPf(pf: string, argv: string[], env: Record<string, string>, cwd: string, timeoutMs: number): Promise<Exec> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', `${pf} "$@"`, 'pf', ...argv], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const so: Buffer[] = [];
    const se: Buffer[] = [];
    let timedOut = false;
    let error: string | undefined;
    child.stdout.on('data', (b: Buffer) => so.push(b));
    child.stderr.on('data', (b: Buffer) => se.push(b));
    child.stdin.on('error', () => {});
    child.stdin.end();
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.on('error', (err) => {
      error = err.message;
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const r: Exec = { exit: code ?? -1, stdout: Buffer.concat(so).toString('utf8'), stderr: Buffer.concat(se).toString('utf8') };
      if (signal) r.signal = signal;
      if (timedOut) r.timedOut = true;
      if (error !== undefined) r.error = error;
      resolve(r);
    });
  });
}
