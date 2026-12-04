// load.ts — reading a cli.toml into its resolved Config and loading the Host
// set (Go: internal/polyforge/cli/config.go Config/HostSet/LoadCellFile/
// mappingWriteConflict and config_validate.go LoadFileConfig/
// applyConfigBytes/ParseConfigBytes/ValidateMappingForDaemon). The file's own
// values with defaults for anything absent; a malformed file is an error,
// never a guess. PF_SERVER/PF_API_KEY are never applied (a Cell's connection
// comes only from its file).

import { closeSync, lstatSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { ERROR_CODES } from '../contract/gen/errors.ts';
import { fsPath, goQuote, readGoText, trimSpace } from './go/text.ts';
import { base as basename, dir as dirname, isAbs, join } from './go/filepath.ts';
import { isNotExist, pathError, readFileError } from './go/oserr.ts';
import {
  DefaultProfile, HostFileName, cellFileName, clashKey, clashReasons, conflicts, discover, normalizeServer,
  profileOfFile, workspaceClashes, type Clash, type IndexEntry, type Party, type WorkspaceProjects,
} from './cellcfg.ts';
import { AmbiguityError, Plan, type Entry } from './mapping.ts';
import { parseDaemonTable, zeroDaemonSettings, type DaemonSettings } from './daemon.ts';
import {
  checkFileRole, parseModelTable, parsePolicyTables, parseStepTiersTable, parseSummarizeTable, type MemoryPolicyFamily,
} from './tables.ts';
import type { SummarizeSettings } from './memorypolicy.ts';
import { parseConfigTOML, UnknownKeyError } from './toml.ts';

/** The default aihub listen address. */
export const defaultServer = 'http://localhost:8420';

/** The resolved configuration of one file. */
export interface Config {
  server: string;
  apiKey: string;
  daemonSocket: string;
  userID: string;
  /** The workspace→projects plan of record (possibly empty). */
  mapping: Plan;
  claudeBin: string;
  daemon: DaemonSettings;
  /** The [summarize] table (null = absent). */
  summarize: SummarizeSettings | null;
  /** The [memory_policy."<path>".<entry>] family (null = none declared). */
  memoryPolicy: MemoryPolicyFamily | null;
  /** A named Cell's [model] source ("" = none). */
  modelSource: string;
  /** The Host-only [step_tiers] catalog (null = no table). */
  stepTiers: Map<string, string[]> | null;
}

/** A typed refusal carrying an api.Error (code + detail); message = Go's api.Error.Error(). */
export class ApiError extends Error {
  readonly code: string;
  readonly detail: string;
  constructor(code: string, detail: string) {
    super(code === '' ? detail : code + ': ' + detail);
    this.name = 'ApiError';
    this.code = code;
    this.detail = detail;
  }
}

function emptyConfig(server: string, daemonSocket: string): Config {
  return {
    server, apiKey: '', daemonSocket, userID: '', mapping: Plan.empty(), claudeBin: '', daemon: zeroDaemonSettings(),
    summarize: null, memoryPolicy: null, modelSource: '', stepTiers: null,
  };
}

/** os.UserHomeDir on Unix ("" when $HOME is unset). */
function homeDir(): string {
  return process.env.HOME ?? '';
}

/** DataDir: $POLYFORGE_DATA_DIR, else <home>/.local/share/polyforge. */
export function dataDir(home: string): string {
  const d = process.env.POLYFORGE_DATA_DIR ?? '';
  if (d !== '') return d;
  return join(home, '.local', 'share', 'polyforge');
}

/** The daemon socket when nothing names one: daemon.sock in DataDir. */
export function defaultDaemonSocket(): string {
  return join(dataDir(homeDir()), 'daemon.sock');
}

/** DefaultConfigPath: $XDG_CONFIG_HOME (absolute only) or ~/.config, then polyforge/cli.toml. */
export function defaultConfigPath(): string {
  let base = process.env.XDG_CONFIG_HOME ?? '';
  if (!isAbs(base)) {
    const home = homeDir();
    if (home === '') return 'polyforge/cli.toml';
    base = join(home, '.config');
  }
  return join(base, 'polyforge', HostFileName);
}

/** LoadFileConfig: the file's own values (a missing file = defaults with an empty mapping). */
export function loadFileConfig(path: string): Config {
  const cfg = emptyConfig(defaultServer, defaultDaemonSocket());
  const p = path === '' ? defaultConfigPath() : path;
  let text: string;
  try {
    text = readGoText(p);
  } catch (err) {
    if (isNotExist(err)) return cfg;
    throw new Error(`config ${p}: ${readFileError(p, err).message}`);
  }
  applyConfigText(cfg, p, text);
  return cfg;
}

/** LoadConfig: LoadFileConfig plus the PF_DAEMON_SOCKET / PF_USER_ID overlays. */
export function loadConfig(path: string): Config {
  const cfg = loadFileConfig(path);
  const sock = process.env.PF_DAEMON_SOCKET ?? '';
  if (sock !== '') cfg.daemonSocket = sock;
  const user = process.env.PF_USER_ID ?? '';
  if (user !== '') cfg.userID = user;
  return cfg;
}

/** ParseConfigBytes: an in-memory cli.toml (the proposed text of an edit). */
export function parseConfigText(path: string, text: string): Config {
  const cfg = emptyConfig(defaultServer, defaultDaemonSocket());
  applyConfigText(cfg, path, text);
  return cfg;
}

/** applyConfigBytes: the one parse of a file's text into cfg. */
function applyConfigText(cfg: Config, path: string, text: string): void {
  let p;
  try {
    p = parseConfigTOML(path, text);
  } catch (err) {
    if (err instanceof UnknownKeyError) throw err;
    throw new Error(`config ${path}: ${(err as Error).message}`);
  }
  checkFileRole(path, p);
  for (const [k, v] of p.flat) {
    switch (k) {
      case 'server': cfg.server = v; break;
      case 'api_key': cfg.apiKey = v; break;
      case 'daemon_socket': cfg.daemonSocket = v; break;
      case 'user_id': cfg.userID = v; break;
      case 'claude_bin': cfg.claudeBin = v; break;
    }
  }
  cfg.daemon = parseDaemonTable(path, p.daemon);
  cfg.modelSource = parseModelTable(path, p.model);
  cfg.stepTiers = parseStepTiersTable(path, p.stepTiers);
  cfg.summarize = parseSummarizeTable(path, p.summarize);
  const entries: Entry[] = p.sections.map((s) => ({ workspace: s.key, projects: s.projects }));
  let plan: Plan;
  try {
    plan = Plan.build(entries);
  } catch (err) {
    throw wrapError(`config ${path}: `, err);
  }
  cfg.mapping = plan;
  cfg.memoryPolicy = parsePolicyTables(path, p.policy, p.sections, plan);
}

/** A wrapped error that keeps the typed cause reachable (Go's %w). */
export class WrappedError extends Error {
  readonly cause: unknown;
  constructor(prefix: string, cause: unknown) {
    super(prefix + (cause instanceof Error ? cause.message : String(cause)));
    this.name = 'WrappedError';
    this.cause = cause;
  }
}

function wrapError(prefix: string, err: unknown): WrappedError {
  return new WrappedError(prefix, err);
}

/** errors.As over WrappedError chains. */
export function asError<T extends Error>(err: unknown, cls: abstract new (...args: never[]) => T): T | null {
  let e: unknown = err;
  while (e !== undefined && e !== null) {
    if (e instanceof cls) return e;
    e = e instanceof WrappedError ? e.cause : undefined;
  }
  return null;
}

/** ValidateWorkspaceRoot: the workspace exists, is a directory, and capsules/ is creatable and writable. */
export function validateWorkspaceRoot(ws: string): void {
  let st;
  try {
    st = statSync(fsPath(ws));
  } catch (err) {
    throw new Error(`workspace ${ws}: ${pathError('stat', ws, err).message}`);
  }
  if (!st.isDirectory()) throw new Error(`workspace ${ws} is not a directory`);
  const capsules = join(ws, 'capsules');
  try {
    mkdirAll(capsules, 0o755);
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ cannot be created: ${(err as Error).message}`);
  }
  const name = join(capsules, `.write-probe-${randomInt(0, 2 ** 32)}`);
  let fd: number;
  try {
    fd = openSync(fsPath(name), 'wx', 0o600);
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ is not writable: ${pathError('open', name, err).message}`);
  }
  closeSync(fd);
  try {
    rmSync(fsPath(name));
  } catch (err) {
    throw new Error(`workspace ${ws}: capsules/ write probe residue: ${pathError('remove', name, err).message}`);
  }
}

/** os.MkdirAll with Go's error: the first failing path, op "mkdir" (or "mkdir" over a non-directory). */
function mkdirAll(p: string, mode: number): void {
  let st;
  try {
    st = statSync(fsPath(p));
  } catch {
    st = null; // any stat error takes the slow path, as in Go
  }
  if (st !== null) {
    if (st.isDirectory()) return;
    throw pathError('mkdir', p, { code: 'ENOTDIR' });
  }
  const parent = dirname(p);
  if (parent !== p) mkdirAll(parent, mode);
  try {
    mkdirSync(fsPath(p), { mode });
  } catch (err) {
    try {
      if (lstatSync(fsPath(p)).isDirectory()) return;
    } catch {
      // fall through to the mkdir error
    }
    throw pathError('mkdir', p, err);
  }
}

/** ValidateMappingForDaemon: every mapped workspace is usable (no mapping passes: the Cell is unbound). */
export function validateMappingForDaemon(cfg: Config): void {
  for (const ws of cfg.mapping.workspaces()) validateWorkspaceRoot(ws);
}

/** ValidateConfigForDaemon: the mapping half plus an explicit operator_agent_dir's readable auth.json. */
export function validateConfigForDaemon(cfg: Config): void {
  validateMappingForDaemon(cfg);
  const d = cfg.daemon.operatorAgentDir;
  if (d !== '') {
    const auth = join(d, 'auth.json');
    try {
      statSync(fsPath(auth));
    } catch (err) {
      throw new Error(`operator_agent_dir ${d}: ${auth} is not readable: ${pathError('stat', auth, err).message}`);
    }
  }
}

/** One named Cell as loaded from its file (invalid "" = valid). */
export interface CellConfig {
  profile: string;
  path: string;
  /** The resolved config; null when a name or parse failure made the Cell invalid. */
  cfg: Config | null;
  invalid: string;
}

/** LoadCellFile: one named Cell file over the Host file's Host-only values. */
export function loadCellFile(host: Config, path: string): Config {
  const cfg = emptyConfig('', host.daemonSocket);
  let text: string;
  try {
    text = readGoText(path);
  } catch (err) {
    throw new Error(`config ${path}: ${readFileError(path, err).message}`);
  }
  applyConfigText(cfg, path, text);
  cfg.daemonSocket = host.daemonSocket;
  const d = cfg.daemon;
  const h = host.daemon;
  d.maxConcurrentJobs = h.maxConcurrentJobs;
  d.maxConcurrentTasks = h.maxConcurrentTasks;
  d.maxConcurrentBars = h.maxConcurrentBars;
  d.barLoadThreshold = h.barLoadThreshold;
  d.harnessRoot = h.harnessRoot;
  d.operatorAgentDir = h.operatorAgentDir;
  d.transientErrorPatterns = h.transientErrorPatterns;
  d.modelErrorPatterns = h.modelErrorPatterns;
  d.slowModelMedianLatency = h.slowModelMedianLatency;
  d.slowModelP90Latency = h.slowModelP90Latency;
  cfg.stepTiers = host.stepTiers;
  return cfg;
}

function cellCompleteness(cfg: Config, path: string): string {
  if (trimSpace(cfg.server) === '') return `config ${path}: server is not set (a Cell's connection needs server and api_key)`;
  try {
    normalizeServer(cfg.server);
  } catch (err) {
    return `config ${path}: ${(err as Error).message}`;
  }
  if (trimSpace(cfg.apiKey) === '') return `config ${path}: api_key is not set (a Cell's connection needs server and api_key)`;
  try {
    validateMappingForDaemon(cfg);
  } catch (err) {
    return `config ${path}: ${(err as Error).message}`;
  }
  return '';
}

/** MappedWorkspaces: a mapping's workspaces with their projects, in declaration order. */
export function mappedWorkspaces(m: Plan | null): WorkspaceProjects[] {
  if (m === null) return [];
  return m.workspaces().map((ws) => ({ path: ws, projects: m.projectsOf(ws) ?? [] }));
}

/** IndexOf: one Cell's rows of the workspace index. */
export function indexOf(profile: string, m: Plan | null): IndexEntry[] {
  if (m === null) return [];
  return m.workspaces().map((ws) => ({ profile, workspace: ws, projects: m.projectsOf(ws) ?? [] }));
}

/** One configuration directory's Host file and named Cell files. */
export class HostSet {
  readonly hostPath: string;
  readonly dir: string;
  readonly host: Config;
  readonly cells: CellConfig[];

  private constructor(hostPath: string, host: Config, cells: CellConfig[]) {
    this.hostPath = hostPath;
    this.dir = dirname(hostPath);
    this.host = host;
    this.cells = cells;
  }

  /** LoadHostSet: the Host file ("" = the default path), every named Cell beside it, then the conflict rules. */
  static load(hostPath = ''): HostSet {
    const path = hostPath === '' ? defaultConfigPath() : hostPath;
    const set = HostSet.loadNamed(path, loadFileConfig(path));
    set.applyConflicts();
    return set;
  }

  /** loadNamedCells: each named Cell judged on its own (name, parse, completeness); no conflicts applied. */
  static loadNamed(hostPath: string, host: Config): HostSet {
    const cells: CellConfig[] = [];
    for (const f of discover(dirname(hostPath))) {
      const c: CellConfig = { profile: f.profile, path: f.path, cfg: null, invalid: '' };
      if (f.nameErr !== '') {
        c.invalid = `${f.path}: ${f.nameErr}`;
      } else {
        try {
          c.cfg = loadCellFile(host, f.path);
          c.invalid = cellCompleteness(c.cfg, f.path);
        } catch (err) {
          c.invalid = (err as Error).message;
        }
      }
      cells.push(c);
    }
    return new HostSet(hostPath, host, cells);
  }

  private applyConflicts(): void {
    const { def, named } = this.parties();
    const bad = conflicts(def, named);
    for (const c of this.cells) {
      const why = bad.get(c.profile);
      if (why !== undefined) c.invalid = why;
    }
  }

  /** The conflict rules' parties: the default Cell and every named Cell valid on its own. */
  parties(): { def: Party; named: Party[] } {
    const def: Party = { profile: DefaultProfile, server: this.host.server, workspaces: mappedWorkspaces(this.host.mapping) };
    const named: Party[] = [];
    for (const c of this.cells) {
      if (c.invalid !== '' || c.cfg === null) continue;
      named.push({ profile: c.profile, server: c.cfg.server, workspaces: mappedWorkspaces(c.cfg.mapping) });
    }
    return { def, named };
  }

  /** A profile's config (null: no such Cell file); invalid carries a configured Cell's refusal. */
  cell(profile: string): { cfg: Config | null; invalid: string } | null {
    if (profile === DefaultProfile) return { cfg: this.host, invalid: '' };
    for (const c of this.cells) if (c.profile === profile) return { cfg: c.cfg, invalid: c.invalid };
    return null;
  }

  /** The file a profile's keys live in. */
  cellPath(profile: string): string {
    return join(this.dir, cellFileName(profile));
  }

  /** The workspace index built from the files on disk (valid Cells only). */
  diskIndex(): IndexEntry[] {
    const out = indexOf(DefaultProfile, this.host.mapping);
    for (const c of this.cells) {
      if (c.invalid !== '' || c.cfg === null) continue;
      out.push(...indexOf(c.profile, c.cfg.mapping));
    }
    return out;
  }
}

/**
 * mappingWriteConflict: refuses (ApiError DAEMON-409) a write of the Cell file
 * at path whose mapping (after) adds a workspace clash with another Cell of
 * the Host set on disk that the file's current mapping (before) lacks.
 */
export function mappingWriteConflict(path: string, before: Plan | null, after: Plan | null): void {
  if (after === null || after.isEmpty() || (before ?? Plan.empty()).equal(after)) return;
  const base = basename(path);
  let profile = profileOfFile(base);
  if (profile === null || base === HostFileName) profile = DefaultProfile;
  let hostPath = path;
  let host = emptyConfig('', '');
  if (profile !== DefaultProfile) {
    hostPath = join(dirname(path), HostFileName);
    try {
      host = loadFileConfig(hostPath);
    } catch (err) {
      throw new Error(`config: the Host file does not load, so the [workspace] mapping of ${path} cannot be judged against the default Cell's — nothing was written: ${(err as Error).message}`);
    }
  }
  let set: HostSet;
  try {
    set = HostSet.loadNamed(hostPath, host);
  } catch (err) {
    throw new Error(`config: the Cell files beside ${hostPath} do not load, so the [workspace] mapping of ${path} cannot be judged against the other Cells' — nothing was written: ${(err as Error).message}`);
  }
  const { def, named } = set.parties();
  let others = named;
  if (profile !== DefaultProfile) others = [def, ...named.filter((p) => p.profile !== profile)];
  const old = mappedWorkspaces(before);
  const cur = mappedWorkspaces(after);
  const why: string[] = [];
  for (const o of others) {
    const had = new Set(workspaceClashes(old, o.workspaces).map(clashKey));
    const added: Clash[] = workspaceClashes(cur, o.workspaces).filter((c) => !had.has(clashKey(c)));
    if (added.length > 0) why.push(`Cell ${o.profile}: ${clashReasons(added).join('; ')}`);
  }
  if (why.length === 0) return;
  throw new ApiError(ERROR_CODES.ErrDaemonConflict,
    `config: the [workspace] mapping of ${path} (Cell ${profile}) would conflict with another Cell — ${why.join('; ')}; nothing was written: a directory may be a workspace of several Cells only with disjoint projects, and no Cell's workspace may lie inside another Cell's`);
}

/**
 * projectTakenError: restates a [workspace."<key>"] set's AmbiguityError as
 * the same-Cell rule naming the workspace that already maps the project;
 * any other error passes unchanged.
 */
export function projectTakenError(path: string, workspaceKey: string | null, err: unknown): unknown {
  const amb = asError(err, AmbiguityError);
  if (workspaceKey === null || amb === null || amb.workspaces.length !== 2) return err;
  let here: string;
  try {
    const target = Plan.build([{ workspace: workspaceKey, projects: [] }]);
    if (target.workspaces().length !== 1) return err;
    here = target.workspaces()[0]!;
  } catch {
    return err;
  }
  let other = amb.workspaces[0]!;
  if (here === amb.workspaces[0]) other = amb.workspaces[1]!;
  else if (here !== amb.workspaces[1]) return err;
  return new Error(`config ${path}: project ${goQuote(amb.project)} is already mapped to workspace ${other} in this Cell — a project maps to one workspace per Cell: unmap it from ${other} first, then map it to ${here}; nothing was written`);
}
