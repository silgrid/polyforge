// common.ts — what the `pf workflows` subcommands share (polyforge#286
// dev.29 C7; Go: internal/polyforge/cli verbs_workflow.go loadLaneDir,
// notAUserLane, userLaneWorkspace, laneReports, laneSetRoot,
// builtinLanesRoot; verbs_workflow_show.go onlyFlags, laneFiles,
// laneFileKind; config_workflows.go readDaemonFacts, stepsWritable,
// cwdWorkspace; verbs_config.go emitJSON).
//
// Cut (TS-SPLIT plan §9 C-4, adopted 12-04): builtinLanesRoot no longer
// falls back on <data>/release/current/workflows — only tools/install.sh
// made that tree; the built-in lanes root is the station's workflows dir.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import type { Plan } from '@polyforge/pf-core/config';
import { encodeLine, go, type GoType } from '@polyforge/pf-core/contract';
import {
  CodeLaneFile, GoPathError, LaneSet, loadUser, load, SharedDir, SkillsDir, SourceWorkspace, userLanesRoot, WorkflowFile,
  type ContractError, type SetLane,
} from '@polyforge/pf-core/workflow';
import type { CliContext, FlagSet } from '../../kernel/index.ts';
import { callEngine } from '../../transport/index.ts';

/** An error carrying its cause (Go's fmt.Errorf with %w): a typed refusal inside stays the one rendered. */
export class Wrapped extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'Wrapped';
  }
}

/** err.Error() of anything thrown. */
export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Go's string order (bytes of the UTF-8 encoding). */
export function compareGo(a: string, b: string): number {
  return a === b ? 0 : Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** sortedKeys: a map's keys in Go string order. */
export function sortedKeys<V>(m: ReadonlyMap<string, V> | null | undefined): string[] {
  return m ? [...m.keys()].sort(compareGo) : [];
}

/** fmt %v of a []string: "[a b]". */
export function goSliceV(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/** filepath.Clean. */
export function goClean(p: string): string {
  if (p === '') return '.';
  const n = normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** filepath.Base. */
export function goBase(p: string): string {
  if (p === '') return '.';
  const t = p.replace(/\/+$/, '');
  if (t === '') return '/';
  return basename(t);
}

/** filepath.Abs against the invocation's working directory. */
export function goAbs(cwd: string, p: string): string {
  return resolve(cwd, p);
}

/** os.Stat(p) succeeds and names a directory. */
export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** os.Stat(p) succeeds. */
export function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/** A Node fs error as Go's *PathError (op: open, or the syscall that failed for read/lstat/stat). */
export function pathError(op: string, path: string, e: unknown): Error {
  const err = e as NodeJS.ErrnoException;
  if (typeof err?.code !== 'string') return e as Error;
  const sys = err.syscall === 'read' || err.syscall === 'lstat' || err.syscall === 'stat' ? err.syscall : op;
  return new GoPathError(sys, path, err.code, err.errno);
}

/** os.ReadFile with Go's error text. */
export function goReadFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (e) {
    throw pathError('open', path, e);
  }
}

/** cli.go stringFlag. */
export function stringFlag(fs: FlagSet, name: string): string {
  return fs.lookup(name)!.value.string();
}

/** onlyFlags: refuses every flag set on the shared `pf workflows` flag set the subcommand does not take. */
export function onlyFlags(fs: FlagSet, verb: string, ...allowed: string[]): void {
  const bad: string[] = [];
  fs.visit((f) => {
    if (!allowed.includes(f.name)) bad.push('--' + f.name);
  });
  if (bad.length > 0) throw new Error(`${verb}: ${bad.join(', ')} belongs to another \`pf workflows\` subcommand (see \`pf help workflows\`)`);
}

/** The writer a document goes to. */
export interface Out {
  stdout: { write(chunk: string | Uint8Array): unknown };
}

/** verbs_config.go emitJSON: json.Encoder, two-space indent, HTML escaped, one trailing newline. */
export function emitJSON<T>(o: Out, t: GoType<T>, v: T): void {
  o.stdout.write(encodeLine(t, v, { indent: '  ' }));
}

export const S = go.string;
export const strs = go.slice(S);

/** nonNil: a nil list as []. */
export function nonNil<T>(list: readonly T[] | null | undefined): T[] {
  return list ? [...list] : [];
}

// ---- the station's facts ------------------------------------------------------

/** daemonFacts: the part of one GET /status read the workflow faces use. */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** readDaemonFacts: the station's status, read once on the Host socket (a failed read answers reachable=false). */
export async function readDaemonFacts(cli: CliContext): Promise<DaemonFacts> {
  let raw: Buffer;
  try {
    raw = await callEngine(cli.engineFor('', cli.hostSocket()), 'GET', '/status');
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  let dir = '';
  try {
    const v = JSON.parse(raw.toString('utf8')) as unknown;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const w = (v as Record<string, unknown>)['workflows_dir'];
      if (typeof w === 'string') dir = w;
    }
  } catch {
    // an unreadable answer names no workflows dir
  }
  return { reachable: true, workflowsDir: dir };
}

/** stepsWritable: a steps.* write needs the running station and its workflows dir; reason names why not. */
export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the workstation launcher runs it) and retry' };
  if (f.workflowsDir === '') return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}

// ---- the lane set roots -------------------------------------------------------

/** builtinLanesRoot: the built-in lanes root the station cli routes to runs (its workflows dir). */
export async function builtinLanesRoot(cli: CliContext): Promise<string> {
  const f = await readDaemonFacts(cli);
  if (f.reachable && f.workflowsDir !== '') return f.workflowsDir;
  throw new Error('no lane set — the station does not answer or names no workflows dir; start the station (the workstation launcher runs it)');
}

/** What laneSetRoot answers: the built-in lanes root, the routed Cell's mapping, the Cells of a shared directory (null otherwise). */
export interface LaneSetRoot {
  root: string;
  mapping: Plan;
  cells: string[] | null;
}

/**
 * laneSetRoot: the built-in lanes root a validation judges against and the
 * [workspace] mapping of the Cell the invocation routes to; in a directory
 * several Cells map, the first candidate Cell answers and cells names
 * every one.
 */
export async function laneSetRoot(cli: CliContext): Promise<LaneSetRoot> {
  let fctx = cli;
  let cells: string[] | null = null;
  let mapping: Plan;
  try {
    mapping = (await cli.routedCellPlanLocal()).plan;
  } catch (err) {
    const amb = cli.ambiguity;
    if (amb === null) throw err;
    cells = amb.candidates.map((c) => c.profile);
    fctx = cli.forCell(cells[0]!);
    mapping = (await fctx.routedCellPlanLocal()).plan;
  }
  const root = await builtinLanesRoot(fctx);
  return { root, mapping, cells };
}

/** userLaneWorkspace: the workspace whose user lane root holds the lane directory dir (absolute, cleaned), if any. */
export function userLaneWorkspace(dir: string): { ws: string; ok: boolean } {
  const root = dirname(dir);
  const ws = dirname(dirname(root));
  return { ws, ok: userLanesRoot(ws) === root };
}

/** A directory named on the command line, judged like validate judges it (Go: workflow.SetLane). */
export type JudgedLane = SetLane;

/**
 * loadLaneDir: one lane directory named on the command line — inside a
 * workspace's user lane root, that workspace's user lane over the built-in
 * lanes (WFC-122 included; a name the set does not list by notAUserLane);
 * any other, a built-in lane with the shared tree beside it (source "").
 */
export async function loadLaneDir(cli: CliContext, d: string): Promise<JudgedLane> {
  const abs = goAbs(cli.cwd, d);
  const { ws, ok } = userLaneWorkspace(abs);
  if (!ok) {
    const { lane, errors } = load(d);
    return { name: goBase(goClean(d)), dir: d, source: '', lane, errors, shadowed: false };
  }
  let root: string;
  try {
    root = (await laneSetRoot(cli)).root;
  } catch (e) {
    throw new Wrapped(`${d} is a user lane of ${ws}, judged over the built-in lanes: ${errText(e)}`, e);
  }
  let lanes: SetLane[];
  try {
    lanes = LaneSet.forWorkspace(root, ws).userLanes();
  } catch (e) {
    throw new Wrapped(`the user lanes of ${ws} are unreadable: ${errText(e)}`, e);
  }
  for (const sl of lanes) if (sl.dir === abs) return sl;
  return notAUserLane(root, abs);
}

/** notAUserLane: a directory under a user lane root the set does not list (`_`-prefixed: no lane; else read by the user lane loader). */
export function notAUserLane(root: string, dir: string): JudgedLane {
  const name = goBase(dir);
  if (name.startsWith('_')) {
    const err: ContractError = {
      code: CodeLaneFile, file: dir, line: 0, path: '',
      message: "a `_`-prefixed directory under a workspace's user lanes is no lane — the lane set never runs it, and a workspace has no shared tree of its own (a user lane's definitions and fragments fall back on the built-in " + SharedDir + '/); rename it to a lane name or remove it',
    };
    return { name, dir, source: SourceWorkspace, lane: null, errors: [err], shadowed: false };
  }
  const { lane, errors } = loadUser(dir, join(root, SharedDir));
  return { name, dir, source: SourceWorkspace, lane, errors, shadowed: false };
}

// ---- --cwd ----------------------------------------------------------------------

/** What a --cwd directory resolves to (Go: cwdResolution). */
export interface CwdResolution {
  /** the mapped workspace holding it (null when none) */
  workspace: string | null;
  projects: string[];
  /** each project's Cell when several Cells map the directory (null otherwise) */
  projectCells: Map<string, string> | null;
  /** the context the station facts are read through */
  factsCtx: CliContext;
}

/**
 * cwdWorkspace: the workspace the routed Cell's [workspace] mapping maps
 * the --cwd directory to — or, in a directory several Cells map, the
 * directory's one workspace with every Cell's projects there.
 */
export async function cwdWorkspace(cli: CliContext, cwd: string): Promise<CwdResolution> {
  const out: CwdResolution = { workspace: null, projects: [], projectCells: null, factsCtx: cli };
  const abs = goAbs(cli.cwd, cwd);
  const cands = (await cli.dirCandidates(abs)) ?? [];
  if (cands.length > 1) {
    out.workspace = cands[0]!.workspace;
    out.projectCells = new Map();
    for (const c of cands) {
      for (const p of c.projects) {
        out.projects.push(p);
        out.projectCells.set(p, c.profile);
      }
    }
    out.factsCtx = cli.forCell(cands[0]!.profile);
    return out;
  }
  let plan: Plan | null = null;
  let err: unknown = null;
  try {
    plan = (await cli.routedCellPlanLocal()).plan;
  } catch (e) {
    err = e;
  }
  if (err !== null && cli.ambiguity !== null && cands.length === 1) {
    // the process cwd is a shared directory and --cwd is not: the --cwd directory's own Cell answers
    out.factsCtx = cli.forCell(cands[0]!.profile);
    try {
      plan = (await out.factsCtx.routedCellPlanLocal()).plan;
      err = null;
    } catch (e) {
      err = e;
    }
  }
  if (err !== null) throw err;
  const ws = plan!.matchWorkspace(abs);
  if (ws !== '') {
    out.workspace = ws;
    out.projects.push(...(plan!.projectsOf(ws) ?? []));
  }
  return out;
}

// ---- the lane directory's files -----------------------------------------------

/** showFile: one entry of the lane directory — a file or a symlink (never followed: no size, no sha256). */
export interface LaneFile {
  path: string;
  kind: string;
  size: number;
  sha256: string;
  symlink: boolean;
}

export const LaneFileT: GoType<LaneFile> = go.struct<LaneFile>('cli.showFile', () => [
  go.field('path', S), go.field('kind', S), go.field('size', go.int), go.field('sha256', S), go.field('symlink', go.bool),
]);

/** laneFileKind: the lane file, its README, a step, a skill, a fragment or a test (one level deep), a script (anywhere under scripts/), or other. */
export function laneFileKind(rel: string): string {
  const oneLevel = (d: string): boolean => {
    if (!rel.startsWith(d + '/')) return false;
    const rest = rel.slice(d.length + 1);
    return rest !== '' && !rest.includes('/');
  };
  if (rel === WorkflowFile) return 'workflow';
  if (rel === 'README.md') return 'readme';
  if (oneLevel('steps')) return 'step';
  if (oneLevel(SkillsDir)) return 'skill';
  if (oneLevel('fragments')) return 'fragment';
  if (oneLevel('tests')) return 'test';
  if (rel.startsWith('scripts/')) return 'script';
  return 'other';
}

function entryOf(rel: string, p: string, d: { isSymbolicLink(): boolean; isFile(): boolean }): LaneFile | null {
  const f: LaneFile = { path: rel, kind: laneFileKind(rel), size: 0, sha256: '', symlink: false };
  if (d.isSymbolicLink()) {
    f.symlink = true;
    return f;
  }
  if (!d.isFile()) return null; // a device, pipe or socket is no lane file
  const raw = goReadFile(p);
  f.size = raw.length;
  f.sha256 = createHash('sha256').update(raw).digest('hex');
  return f;
}

/**
 * laneFiles: every file and symlink under the lane directory dir (Go's
 * filepath.WalkDir: lexical, symlinks listed and never followed), by
 * relative path. A walk failure throws with the entries so far dropped.
 */
export function laneFiles(dir: string): LaneFile[] {
  const out: LaneFile[] = [];
  let root;
  try {
    root = lstatSync(dir);
  } catch (e) {
    throw pathError('lstat', dir, e);
  }
  // filepath.Rel(dir, p), slash-separated
  const rel = (p: string): string => relative(dir, p) || '.';
  const walk = (p: string): void => {
    let ents: Dirent[];
    try {
      ents = readdirSync(p, { withFileTypes: true });
    } catch (e) {
      throw pathError('open', p, e);
    }
    ents.sort((a, b) => compareGo(a.name, b.name));
    for (const e of ents) {
      const q = join(p, e.name);
      if (e.isDirectory()) {
        walk(q);
        continue;
      }
      const f = entryOf(rel(q), q, e);
      if (f !== null) out.push(f);
    }
  };
  if (root.isDirectory()) walk(dir);
  else {
    const f = entryOf('.', dir, root);
    if (f !== null) out.push(f);
  }
  return out.sort((a, b) => compareGo(a.path, b.path));
}
