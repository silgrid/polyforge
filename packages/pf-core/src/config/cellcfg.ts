// cellcfg.ts — the pure model of a Host and its Cells (Go:
// internal/polyforge/cellcfg profile.go, schema.go, load.go, conflict.go):
// the profile-name syntax, the per-Cell file naming, the Host/Cell key
// partition, Cell file discovery, the cwd→Cell resolution and the conflict
// rules between Cells. It parses no TOML (toml.ts does) and starts nothing.
//
// One Host file (`cli.toml`) carries the Host keys and the `default` Cell's
// keys; one `cli-<profile>.toml` per named Cell carries that Cell's keys.
// The data-dir layout half of Go's cellcfg (layout-version, cells/<p>/) is
// src/layout/datadir.ts; the one-time cell-layout migration (migrate.go) is
// cut in dev.29 (cut-list D6) and the data-dir flock (hostlock.go) is
// the station's data-dir guard <data-dir>/station.lock (pf-station
// src/engine/datalock.ts, on R1's holder record in writelock.ts).

import { readdirSync, realpathSync, statSync } from 'node:fs';
import { compareGo, decodeGoString, fsPath, goLen, goQuote, goToLower, trimSpace } from './go/text.ts';
import { abs, clean, isAbs, join, rel } from './go/filepath.ts';
import { parseURL } from './go/url.ts';
import { isNotExist, pathError } from './go/oserr.ts';

// ---------------------------------------------------------------------------
// profile.go

/** The reserved name of the Cell the Host file defines. */
export const DefaultProfile = 'default';
/** The Host file's base name. */
export const HostFileName = 'cli.toml';
/** The retired multi-daemon configuration directory, refused by name. */
export const InstancesDirName = 'instances';

const profileRE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** ValidName: a profile name's syntax ("" = valid, else the refusal). */
export function validName(name: string): string {
  if (!profileRE.test(name)) {
    return `profile ${goQuote(name)} is not a valid name: it must match [a-z0-9][a-z0-9-]{0,31}`;
  }
  return '';
}

/** ValidNamedProfile: the syntax, and the reserved `default` ("" = valid). */
export function validNamedProfile(name: string): string {
  const err = validName(name);
  if (err !== '') return err;
  if (name === DefaultProfile) {
    return `profile ${goQuote(name)} is reserved for the Host file ${HostFileName} (cli-${DefaultProfile}.toml is refused)`;
  }
  return '';
}

/** The file a profile's keys live in: cli.toml for default, cli-<profile>.toml otherwise. */
export function cellFileName(profile: string): string {
  if (profile === DefaultProfile || profile === '') return HostFileName;
  return `cli-${profile}.toml`;
}

/** The deploy configuration file a profile's deploys read (polyforge#75). */
export function deployEnvFileName(profile: string): string {
  if (profile === DefaultProfile || profile === '') return 'deploy.env';
  return `deploy-${profile}.env`;
}

/** The one refusal text for a profile no Cell is configured under. */
export function unknownProfileDetail(profile: string, cfgDir: string): string {
  return `unknown profile ${goQuote(profile)}: no Cell is configured under that name — expected ${join(cfgDir, cellFileName(profile))} (add the Cell in the workstation's settings, which writes that file)`;
}

/** The profile a base file name names (null: not a Cell file at all; an invalid name is still answered). */
export function profileOfFile(base: string): string | null {
  if (base === HostFileName) return DefaultProfile;
  if (!base.startsWith('cli-') || !base.endsWith('.toml')) return null;
  let p = base.slice('cli-'.length);
  p = p.slice(0, p.length - '.toml'.length);
  return p === '' ? null : p;
}

// ---------------------------------------------------------------------------
// schema.go

/** The one owner of a configuration key. */
export type Scope = 'host' | 'cell';
export const ScopeHost: Scope = 'host';
export const ScopeCell: Scope = 'cell';

/** How a running Host applies a changed value. */
export type Class = 'live' | 'next-claim' | 'restart-only' | 'connection-change' | 'cli-only' | 'read-only';
export const ClassLive: Class = 'live';
export const ClassNextClaim: Class = 'next-claim';
export const ClassRestartOnly: Class = 'restart-only';
export const ClassConnection: Class = 'connection-change';
export const ClassCLIOnly: Class = 'cli-only';
export const ClassReadOnly: Class = 'read-only';

/** One row of the Host/Cell partition. */
export interface Key {
  name: string;
  section: string;
  scope: Scope;
  class: Class;
}

const k = (name: string, section: string, scope: Scope, cls: Class): Key => ({ name, section, scope, class: cls });

/** The one Host/Cell key table (docs/reference/config.md mirrors it). */
export const Keys: readonly Key[] = Object.freeze([
  k('daemon_socket', '', ScopeHost, ClassRestartOnly),
  k('max_concurrent_jobs', 'daemon', ScopeHost, ClassLive),
  k('max_concurrent_tasks', 'daemon', ScopeHost, ClassLive),
  k('max_concurrent_bars', 'daemon', ScopeHost, ClassLive),
  k('bar_load_threshold', 'daemon', ScopeHost, ClassLive),
  k('step_tiers', 'step_tiers', ScopeHost, ClassLive),
  k('transient_error_patterns', 'daemon', ScopeHost, ClassLive),
  k('model_error_patterns', 'daemon', ScopeHost, ClassLive),
  k('slow_model_median_latency', 'daemon', ScopeHost, ClassLive),
  k('slow_model_p90_latency', 'daemon', ScopeHost, ClassLive),
  k('harness_root', 'daemon', ScopeHost, ClassRestartOnly),
  k('operator_agent_dir', 'daemon', ScopeHost, ClassRestartOnly),
  k('python', 'daemon', ScopeHost, ClassRestartOnly),
  k('container_engine', 'daemon', ScopeHost, ClassRestartOnly),
  k('layout_version', '', ScopeHost, ClassReadOnly),
  k('server', '', ScopeCell, ClassConnection),
  k('api_key', '', ScopeCell, ClassConnection),
  k('user_id', '', ScopeCell, ClassCLIOnly),
  k('claude_bin', '', ScopeCell, ClassLive),
  k('step_timeout', 'daemon', ScopeCell, ClassLive),
  k('stall_window', 'daemon', ScopeCell, ClassLive),
  k('ask_warm_window', 'daemon', ScopeCell, ClassRestartOnly),
  k('ask_auto_reply_enabled', 'daemon', ScopeCell, ClassLive),
  k('ask_auto_reply_timeout', 'daemon', ScopeCell, ClassLive),
  k('command_path', 'daemon', ScopeCell, ClassLive),
  k('cell_max_concurrent_jobs', 'daemon', ScopeCell, ClassLive),
  k('machine_id', 'daemon', ScopeCell, ClassRestartOnly),
  k('heartbeat_every', 'daemon', ScopeCell, ClassLive),
  k('agent_language', 'daemon', ScopeCell, ClassLive),
  k('source', 'model', ScopeCell, ClassRestartOnly),
  k('workspace', 'workspace', ScopeCell, ClassNextClaim),
  k('models', 'summarize', ScopeCell, ClassLive),
  k('language', 'summarize', ScopeCell, ClassLive),
  k('interval_sec', 'summarize', ScopeCell, ClassLive),
  k('memory_policy', 'memory_policy', ScopeCell, ClassNextClaim),
].map((x) => Object.freeze(x)));

/** The row of (section, name); a [workspace], [memory_policy] or [step_tiers] row by its section alone. */
export function lookup(section: string, name: string): Key | null {
  for (const key of Keys) {
    if (key.section !== section) continue;
    if (key.name === name || section === 'workspace' || section === 'memory_policy' || section === 'step_tiers') return key;
  }
  return null;
}

/** Whether (section, name) is a Host-only key. */
export function hostOnly(section: string, name: string): boolean {
  const key = lookup(section, name);
  return key !== null && key.scope === ScopeHost;
}

/** The Host-only key names, sorted (refusal texts). */
export function hostOnlyKeyNames(): string[] {
  return Keys.filter((x) => x.scope === ScopeHost && x.class !== ClassReadOnly).map((x) => x.name).sort(compareGo);
}

// ---------------------------------------------------------------------------
// load.go

/** One named Cell's file found next to the Host file (nameErr "" = a valid named profile). */
export interface CellFile {
  profile: string;
  path: string;
  nameErr: string;
}

/** The named Cell files in the Host file's directory, sorted by profile; a retired instances/ dir is refused. */
export function discover(dir: string): CellFile[] {
  const inst = join(dir, InstancesDirName);
  let instIsDir = false;
  try {
    instIsDir = statSync(fsPath(inst)).isDirectory();
  } catch {
    // absent or unreadable: not the retired form
  }
  if (instIsDir) {
    throw new Error(`${inst}: the ${InstancesDirName}/ directory is not a configuration form — move each instance into ${dir} as cli-<profile>.toml and remove the directory`);
  }
  let ents;
  try {
    ents = readdirSync(fsPath(dir), { withFileTypes: true, encoding: 'buffer' });
  } catch (err) {
    if (isNotExist(err)) return [];
    throw pathError('open', dir, err);
  }
  const named = ents.map((e) => ({ name: decodeGoString(e.name), isDir: e.isDirectory() }));
  const out: CellFile[] = [];
  for (const e of named.sort((a, b) => compareGo(a.name, b.name))) {
    if (e.isDir || e.name === HostFileName) continue;
    const p = profileOfFile(e.name);
    if (p === null) continue;
    out.push({ profile: p, path: join(dir, e.name), nameErr: validNamedProfile(p) });
  }
  // sort.Slice is not stable, but profiles of distinct file names are distinct
  out.sort((a, b) => compareGo(a.profile, b.profile));
  return out;
}

/** One row of the effective workspace index. */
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
    if (goLen(w) > depth.get(e.profile)!) {
      cand.workspace = e.workspace;
      depth.set(e.profile, goLen(w));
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
  const r = rel(root, p);
  if (r === null) return false;
  return r !== '.' && r !== '..' && !isAbs(r) && !(r.length >= 3 && r.slice(0, 3) === '../');
}

// ---------------------------------------------------------------------------
// conflict.go

/** NormalizeServer: scheme://host:port, lowercase, default port explicit (throws the refusal). */
export function normalizeServer(raw: string): string {
  const s = trimSpace(raw);
  if (s === '') throw new Error('server is empty');
  const u = parseURL(s);
  if (u === null || u.scheme === '' || u.host === '') {
    throw new Error(`server ${goQuote(raw)} is not an absolute http(s) URL`);
  }
  const scheme = goToLower(u.scheme);
  if (scheme !== 'http' && scheme !== 'https') throw new Error(`server ${goQuote(raw)} is not an http(s) URL`);
  const host = goToLower(u.hostname);
  let port = u.port;
  if (port === '') port = scheme === 'https' ? '443' : '80';
  return `${scheme}://${host}:${port}`;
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
  let a: string;
  try {
    a = abs(p);
  } catch {
    a = clean(p);
  }
  try {
    return clean(decodeGoString(realpathSync.native(fsPath(a), { encoding: 'buffer' })));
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

/** The comparable key of a Clash (Go compares the struct by value). */
export function clashKey(c: Clash): string {
  return c.path + '\u0000' + c.other + '\u0000' + c.project;
}
