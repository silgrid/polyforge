import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hubNamePattern } from '@polyforge/contract';
import { trimSpace } from '@polyforge/contract/host';
import { byteText, diagnosticString as goQuote, PfError } from '@polyforge/kernel';
import type { Plan } from './mapping.ts';

const compareGo = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const DefaultProfile = 'default';
export const defaultServer = 'http://localhost:8420';

export class ApiError extends PfError {
  constructor(code: string, detail: string) {
    super(code, detail);
    this.name = 'ApiError';
  }
}

export function validName(name: string): string {
  if (!hubNamePattern.test(name)) {
    return `profile ${goQuote(name)} is not a valid name: it must match [a-z0-9][a-z0-9-]{0,31}`;
  }
  return '';
}

export function deployEnvFileName(profile: string): string {
  if (profile === DefaultProfile || profile === '') return 'deploy.env';
  return `deploy-${profile}.env`;
}

export function unknownProfileDetail(profile: string, configDir: string): string {
  return `unknown profile ${goQuote(profile)}: no AIHub connection is configured under that name — add it in 设置 › AIHub (${join(configDir, 'config.toml')})`;
}

export function mappedWorkspaces(m: Plan | null): WorkspaceProjects[] {
  if (m === null) return [];
  return m.workspaces().map((ws) => ({ path: ws, projects: m.projectsOf(ws) ?? [] }));
}

/** IndexOf: one Cell's rows of the workspace index. */
export function indexOf(profile: string, m: Plan | null): IndexEntry[] {
  if (m === null) return [];
  return m.workspaces().map((ws) => ({ profile, workspace: ws, projects: m.projectsOf(ws) ?? [] }));
}

export interface IndexEntry {
  profile: string;
  workspace: string;
  projects: string[];
}

/** One Cell whose mapped workspace is a cwd or one of its ancestors. */
export interface CwdCandidate {
  profile: string;
  workspace: string;
  projects: string[];
}

/** The resolver's refusal when a cwd is a workspace of several Cells and the project hint picks none. */
export class AmbiguousCwdError extends Error {
  readonly cwd: string;
  readonly project: string;
  readonly candidates: CwdCandidate[];
  constructor(cwd: string, project: string, candidates: CwdCandidate[]) {
    const cells = candidates.map((c) => `Cell ${c.profile} maps ${projectList(c.projects)} in ${c.workspace}`);
    const why = project !== '' ? `project ${goQuote(project)} picks none of them` : 'this command names no project';
    super(`the working directory ${cwd} is a workspace of ${candidates.length} Cells (${cells.join('; ')}) and ${why}, so the command's Cell is ambiguous and nothing was sent — name the project with --project <project> or the work item as <project>#<seq>, or name the Cell with --profile <name>`);
    this.name = 'AmbiguousCwdError';
    this.cwd = cwd;
    this.project = project;
    this.candidates = candidates;
  }
}

function projectList(ps: readonly string[]): string {
  if (ps.length === 0) return 'no project';
  return 'project(s) ' + ps.join(', ');
}

/** Every Cell whose mapped workspace is cwd or an ancestor (both symlink-resolved), sorted by profile. */
export function candidates(index: readonly IndexEntry[], cwd: string): CwdCandidate[] {
  if (cwd === '') return [];
  const c = resolvePath(cwd);
  const byProfile = new Map<string, CwdCandidate>();
  const depth = new Map<string, number>();
  const order: string[] = [];
  for (const e of index) {
    const w = resolvePath(e.workspace);
    if (c !== w && !isUnder(c, w)) continue;
    let cand = byProfile.get(e.profile);
    if (cand === undefined) {
      cand = { profile: e.profile, workspace: '', projects: [] };
      byProfile.set(e.profile, cand);
      depth.set(e.profile, -1);
      order.push(e.profile);
    }
    if (w.length > depth.get(e.profile)!) {
      cand.workspace = e.workspace;
      depth.set(e.profile, w.length);
    }
    for (const p of e.projects) if (!cand.projects.includes(p)) cand.projects.push(p);
  }
  order.sort(compareGo);
  return order.map((p) => ({ ...byProfile.get(p)!, projects: [...byProfile.get(p)!.projects] }));
}

/**
 * MatchCwd: the one Cell an invocation run in cwd resolves to (null: no
 * candidate, the resolver falls through to default); several candidates are
 * told apart by the project hint, else AmbiguousCwdError.
 */
export function matchCwd(index: readonly IndexEntry[], cwd: string, project: string): string | null {
  const cands = candidates(index, cwd);
  if (cands.length === 0) return null;
  if (cands.length === 1) return cands[0]!.profile;
  if (project !== '') {
    const here: string[] = [];
    const anywhere: string[] = [];
    for (const c of cands) {
      if (c.projects.includes(project)) here.push(c.profile);
      for (const e of index) {
        if (e.profile === c.profile && e.projects.includes(project)) {
          anywhere.push(c.profile);
          break;
        }
      }
    }
    if (here.length === 1) return here[0]!;
    if (here.length === 0 && anywhere.length === 1) return anywhere[0]!;
  }
  throw new AmbiguousCwdError(cwd, project, cands);
}

function isUnder(p: string, root: string): boolean {
  return p !== root && p.startsWith(root === '/' ? '/' : root + '/');
}

/** NormalizeServer: scheme://host:port, lowercase, default port explicit (throws the refusal). */
export function normalizeServer(raw: string): string {
  const s = trimSpace(raw);
  if (s === '') throw new Error('server is empty');
  // Identity records preserve Unicode, explicit ports and IPv6 zones; WHATWG URL rewrites or rejects them.
  const match = /^([a-z][a-z\d+.-]*):\/\/(?:[^/?#\s]*@)?(\[[^\]\s]+\]|[^:/?#@\s\\]*)(?::(\d*))?(?=[/?#]|$)/i.exec(s);
  const invalid = () => new Error(`server ${goQuote(raw)} is not an absolute http(s) URL`);
  if (!match || (!match[2] && !match[3]) || /%(?![a-f\d]{2})/i.test(s.split('?')[0]!)) throw invalid();
  const scheme = match[1]!.toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') throw new Error(`server ${goQuote(raw)} is not an http(s) URL`);
  const name = match[2]!;
  if (/%(?!25)[0-7]/.test(name)) throw invalid();
  let host: string;
  try { host = decodeURIComponent(name.startsWith('[') ? name.slice(1, -1) : name); }
  catch { throw invalid(); }
  return `${scheme}://${host.replaceAll('İ', 'i').toLowerCase()}:${match[3] || (scheme === 'https' ? '443' : '80')}`;
}

/** One mapped workspace path and the projects the Cell maps there. */
export interface WorkspaceProjects {
  path: string;
  projects: string[];
}

/** One Cell's identity-domain facts the conflict rules compare. */
export interface Party {
  profile: string;
  server: string;
  workspaces: WorkspaceProjects[];
}

/** A workspace path's physical absolute spelling (symlinks resolved when it exists, cleaned otherwise). */
export function resolvePath(p: string): string {
  const a = resolve(p);
  try {
    return byteText(realpathSync.native(a, { encoding: 'buffer' }));
  } catch {
    return a;
  }
}

/** One of a and b (physical paths) is the other's strict ancestor; equal paths are not nested. */
export function nested(a: string, b: string): boolean {
  if (a === b) return false;
  const trim = (x: string) => (x.endsWith('/') ? x.slice(0, -1) : x);
  return a.startsWith(trim(b) + '/') || b.startsWith(trim(a) + '/');
}

/** One workspace conflict between two Cells' mappings (physical paths). */
export interface Clash {
  path: string;
  other: string;
  project: string;
}

/**
 * Conflicts: profile → reason for every invalid named Cell (the default is
 * the baseline, never invalidated); independent of the order of named.
 */
export function conflicts(def: Party | null, named: readonly Party[]): Map<string, string> {
  const out = new Map<string, string>();
  interface Norm { server: string; ws: WorkspaceProjects[] }
  const n = (p: Party): Norm => {
    let s = '';
    try {
      s = normalizeServer(p.server);
    } catch {
      s = '';
    }
    return { server: s, ws: resolveWorkspaces(p.workspaces) };
  };
  const add = (profile: string, reason: string) => {
    const prev = out.get(profile);
    if (prev !== undefined) {
      if (prev.includes(reason)) return;
      out.set(profile, prev + '; ' + reason);
      return;
    }
    out.set(profile, reason);
  };
  const conflict = (a: Norm, b: Norm): string => {
    if (a.server !== '' && a.server === b.server) return 'same AIHub server ' + a.server;
    const why = clashReasons(clashesOf(a.ws, b.ws));
    return why.length > 0 ? why[0]! : '';
  };
  const sorted = [...named].sort((a, b) => compareGo(a.profile, b.profile));
  const norms = sorted.map(n);
  if (def !== null) {
    const dn = n(def);
    sorted.forEach((p, i) => {
      const why = conflict(norms[i]!, dn);
      if (why !== '') add(p.profile, 'conflicts with the default Cell: ' + why);
    });
  }
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const why = conflict(norms[i]!, norms[j]!);
      if (why !== '') {
        add(sorted[i]!.profile, `conflicts with Cell ${sorted[j]!.profile}: ${why}`);
        add(sorted[j]!.profile, `conflicts with Cell ${sorted[i]!.profile}: ${why}`);
      }
    }
  }
  return out;
}

/** Every workspace conflict between two Cells' mappings, symlinks resolved, in a's then b's order. */
export function workspaceClashes(a: readonly WorkspaceProjects[], b: readonly WorkspaceProjects[]): Clash[] {
  return clashesOf(resolveWorkspaces(a), resolveWorkspaces(b));
}

/** Clashes rendered as reasons: one per pair of workspaces, a shared directory's projects joined. */
export function clashReasons(cs: readonly Clash[]): string[] {
  const out: string[] = [];
  const at = new Map<string, number>();
  const projects: string[][] = [];
  for (const c of cs) {
    const key = c.path + '\u0000' + c.other;
    let i = at.get(key);
    if (i === undefined) {
      i = out.length;
      at.set(key, i);
      out.push('');
      projects.push([]);
    }
    if (c.project !== '') projects[i]!.push(c.project);
    if (c.path === c.other) {
      out[i] = `workspace ${c.path} maps project(s) ${projects[i]!.join(', ')} in both Cells (a directory's project names one Cell)`;
    } else {
      out[i] = `workspace ${c.path} overlaps ${c.other}`;
    }
  }
  return out;
}

function resolveWorkspaces(input: readonly WorkspaceProjects[]): WorkspaceProjects[] {
  return input.map((w) => ({ path: resolvePath(w.path), projects: w.projects }));
}

function clashesOf(a: readonly WorkspaceProjects[], b: readonly WorkspaceProjects[]): Clash[] {
  const out: Clash[] = [];
  for (const x of a) {
    for (const y of b) {
      if (x.path === y.path) {
        for (const p of sharedProjects(x.projects, y.projects)) out.push({ path: x.path, other: y.path, project: p });
        continue;
      }
      if (nested(x.path, y.path)) out.push({ path: x.path, other: y.path, project: '' });
    }
  }
  return out;
}

function sharedProjects(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((p) => b.includes(p));
}
