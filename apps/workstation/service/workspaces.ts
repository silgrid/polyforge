import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { access, chmod, lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { projectsGet, projectsList } from '@polyforge/pf-cli/verbs/admin';
import { initWorkspace } from '@polyforge/pf-cli/verbs/config';
import { opsStatus } from '@polyforge/pf-cli/verbs/exec';
import { dataDir, defaultConfigPath, resolvePath } from '@polyforge/pf-core/config';
import { matchWorkspace } from '@polyforge/shared';
import type {
  Binding, BindingConflict, BindingError, BuiltinState, CellRef, CellState, InitResult, Workspace, WorkspaceDeletePlan, WorkspaceFolder,
  WorkspaceFolders, WorkspaceIndex,
} from '@polyforge/shared';
import { cellRows, fileHash, readCellConfig, readRegistry, writeConfig } from './cells.ts';
import { contains } from './config.ts';
import { mapLimited, profileName as profilePattern, projectName as projectPattern } from './data-scope.ts';
import type { DefaultCell } from './host-aihub.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { jsonOf, pfHttpError, PfRefusal, settled, wireDoc } from './station-pf.ts';
import type { Pf } from './station-pf.ts';
import type { OpContext } from '@polyforge/pf-cli/kernel';
import type { ConfigWriteInput } from '@polyforge/pf-cli/verbs/config';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';
import type { Pair, RouteHandler, WorkspaceActivity, WorkspaceScope } from './workspace-index.ts';

// This service owns the registry; Cell/project mappings remain in pf and use its config lock and CAS.
const fileName = 'workspaces.json';
const maxWorkspaces = 64;
/** Deleted workspaces remembered for their sessions; the oldest go first. */
const maxDeleted = 256;
const maxFileBytes = 512 * 1024;
const maxEntries = 500;
const cacheMs = 10_000;
/** The project checks of a binding that run at once: a share of the station pf's service-wide limit (pfConcurrency 8). */
const projectChecks = 4;
/** A config write or init waits for the running daemon's reload (pf's own client gives that 120 s), so allow more. */
const editTimeoutMs = 150_000;
const hashPattern = /^(?:[a-f0-9]{64}|absent)$/;
const route = /^\/api\/workspaces(?:\/(folders|init|projects|binding|delete|register|deregister))?$/;
const isNativeWrite = (sub: string | undefined) => sub === 'register' || sub === 'deregister';
export const nativeWorkspaceWrite = (path: string): boolean => isNativeWrite(route.exec(path)?.[1]);
const damagedRegistry = '工作空间登记表已损坏，下次修改时会重建。';
const saveFailed = '无法保存工作空间登记表。';
const configUnreadable = '当前无法读取该 AIHub 的配置。';
/** pf's refusal of a mapping that takes a project the Cell maps elsewhere (verbs_config.go projectTakenError). */
const pfTaken = /project "([^"]+)" is already mapped to workspace (.+?) in this Cell/;

type Entry = { path: string; name: string; addedAt: string; disabled?: true };
/** A deleted workspace: the sessions that ran in it stay, read-only, grouped under its name. */
type Tombstone = { path: string; name: string; deletedAt: string };
type Mapping = Binding & { path: string };
type PfView = { cells: CellRef[]; mappings: Mapping[] } | { unavailable: string };
/** One Cell's `pf config list`: its file hash, its mappings and, per mapped path, the memory_policy entries its file declares. */
type CellConfig = { hash: string; mappings: Mapping[]; declared: (path: string) => string[] };

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && value.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(value) && value.trim().length > 0;
}

/** An absolute, normalized path pf can quote in `[workspace."<path>"]`; `/` is one, and the root checks refuse it. */
function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value) &&
    resolve(value) === value && value.isWellFormed() && !/["\\\x00-\x1f\x7f]/.test(value);
}

/** A first-level folder name of the root: one path segment that is no dot folder (so neither . nor ..). */
const validFolder = (value: unknown): value is string => validName(value) && !value.includes('/') && !value.startsWith('.');

/** The add request's bindings: at most one per Cell, each with 1–64 distinct project names. */
function requestedBindings(value: unknown): Binding[] {
  const invalid = () => new HttpError(400, 'bindings 须为每个 AIHub 至多一项，每项含 1–64 个不重复的项目名。');
  if (!Array.isArray(value) || value.length > 16) throw invalid();
  const seen = new Set<string>();
  return value.map(raw => {
    const row = record(raw);
    const profile = row?.profile;
    const projects = row?.projects;
    if (!row || Object.keys(row).sort().join(',') !== 'profile,projects' || typeof profile !== 'string' || !profilePattern.test(profile) ||
        seen.has(profile) || !Array.isArray(projects) || !projects.length || projects.length > 64 || new Set(projects).size !== projects.length ||
        !projects.every(name => typeof name === 'string' && projectPattern.test(name))) throw invalid();
    seen.add(profile);
    return { profile, projects: projects as string[] };
  });
}

const writableState = (state: CellState | undefined) => state === 'serving' || state === 'degraded';
const writableCell = (cell: CellRef | undefined) => writableState(cell?.state);
/** The built-in AIHub's states in which pf cannot read its projects (`unknown` is tried). */
const builtinDown = new Set<BuiltinState>(['starting', 'stopped', 'failed', 'disabled']);
const builtinNotRunning = '内置 AIHub 未运行，启动后才能绑定它的项目。';
const placeholderCell = '此主机没有默认 AIHub（pf 的 default 未配置），不能绑定它的项目。';

/** Why projects of this Cell cannot be bound now: pf's unset default, or the built-in AIHub not running. */
function builtinBlock(cell: CellRef | undefined): string | undefined {
  if (cell?.placeholder) return placeholderCell;
  if (cell?.builtin && builtinDown.has(cell.builtin)) return builtinNotRunning;
}
const nested = (a: string, b: string) => a !== b && (contains(a, b) || contains(b, a));

/** pf's words for a call it did not answer usably. */
function failure(result: unknown): string {
  return result instanceof PfRefusal ? result.reason() : '返回结果无法识别。';
}

/** pf `config list` rows `[workspace."<path>"]` = "a,b" of one Cell; undefined when the document is not a config list. */
function mappingsFrom(doc: Data | undefined, profile: string): Mapping[] | undefined {
  if (!Array.isArray(doc?.items)) return;
  return doc.items.flatMap(raw => {
    const item = record(raw);
    const key = item?.section === true && typeof item.key === 'string' ? /^\[workspace\."(.+)"\]$/.exec(item.key)?.[1] : undefined;
    if (!key || !isAbsolute(key)) return [];
    const projects = typeof item?.value === 'string' ? item.value.split(',').map(name => name.trim()).filter(Boolean) : [];
    return [{ path: resolve(key), profile, projects }];
  });
}

/** One Cell's config list document, or undefined when it is unreadable (no items or no file hash). */
function cellConfig(doc: Data | undefined, profile: string): CellConfig | undefined {
  const mappings = mappingsFrom(doc, profile);
  const hash = fileHash(doc);
  if (!mappings || !hash) return;
  const policy = record(doc?.memory_policy);
  return {
    hash, mappings,
    // pf lists, per mapped path, `default` and every mapped project, each with whether the file declares its table.
    declared: path => Object.entries(record(policy?.[path]) ?? {}).flatMap(([entry, raw]) => record(raw)?.declared === true ? [entry] : []),
  };
}

type Registry = { entries: Entry[]; deleted: Tombstone[]; damaged: boolean };

function load(path: string): Registry {
  const damaged: Registry = { entries: [], deleted: [], damaged: true };
  const file = readSmallFile(path, maxFileBytes);
  if (file.kind === 'missing') return { entries: [], deleted: [], damaged: false };
  if (file.kind !== 'file') return damaged;
  try {
    const doc = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)));
    const rows = doc?.version === 1 && Array.isArray(doc.workspaces) && doc.workspaces.length <= maxWorkspaces ? doc.workspaces : undefined;
    // `deleted` is written only once a workspace was deleted.
    const gone = doc?.deleted === undefined ? [] : Array.isArray(doc.deleted) && doc.deleted.length <= maxDeleted ? doc.deleted : undefined;
    if (!rows || !gone) return damaged;
    const entries: Entry[] = [];
    for (const raw of rows) {
      const row = record(raw);
      if (!row || !validPath(row.path) || row.path === '/' || !validName(row.name) || typeof row.addedAt !== 'string' ||
          row.addedAt.length > 64 || (row.disabled !== undefined && row.disabled !== true) ||
          entries.some(entry => entry.path === row.path || nested(entry.path, row.path as string))) {
        return damaged;
      }
      entries.push({ path: row.path, name: row.name, addedAt: row.addedAt, ...(row.disabled ? { disabled: true as const } : {}) });
    }
    const deleted: Tombstone[] = [];
    for (const raw of gone) {
      const row = record(raw);
      if (!row || !validPath(row.path) || row.path === '/' || !validName(row.name) || typeof row.deletedAt !== 'string' ||
          row.deletedAt.length > 64 || deleted.some(item => item.path === row.path)) {
        return damaged;
      }
      deleted.push({ path: row.path, name: row.name, deletedAt: row.deletedAt });
    }
    return { entries, deleted, damaged: false };
  } catch { return damaged; }
}

/** The entry with `disabled` set or cleared. */
function withDisabled(entry: Entry, disabled: boolean): Entry {
  const { disabled: _, ...rest } = entry;
  return disabled ? { ...rest, disabled: true } : rest;
}

/** The text of a conflict: the owner's words, then the Cell. */
const conflictText = ({ profile, project, path, name }: BindingConflict) => `项目 ${project} 已绑定到工作空间 ${name ?? path}（AIHub ${profile}）。`;

/**
 * `host`: where the root lives on the machine that runs the workstation (Config.workspaceHost), shown as the index's
 * hostRoot. `activity`: the station's sessions and terminals in a directory, for the delete's checks. `builtin`: the
 * default Cell's identity and the built-in AIHub's state (host-aihub.ts), marked on the index's default Cell.
 */
export function createWorkspaces({ pf, root, state, host, activity, builtin, nativeInstall, now = Date.now }: {
  pf: Pf; root: string; state: string; host?: string | null; activity?: WorkspaceActivity; nativeInstall?: string;
  builtin?: () => Promise<DefaultCell>; now?: () => number;
}) {
  const hostRoot = host ?? null;
  const file = join(state, fileName);
  const initial = load(file);
  let entries = initial.entries;
  let deleted = initial.deleted;
  let damaged = initial.damaged;
  let cached: { at: number; view: Promise<PfView> } | undefined;
  let writing = false;
  const protectedRoots = nativeInstall === undefined ? [] : [state, nativeInstall, '/proc', '/sys', '/dev', join(root, 'Library'),
    dirname(defaultConfigPath()), dataDir(root)];
  const protectedPath = (path: string) => path === '/' || path === root || protectedRoots.some(dir => {
    const overlaps = (at: string) => at === path || nested(at, path);
    return overlaps(dir) || overlaps(resolvePath(dir));
  });

  /** One Cell's business read through pf in the root (10 s): its value, or pf's refusal. */
  const read = <R>(op: string, profile: string, body: (ctx: OpContext) => Promise<R>) => settled(pf.cell(op, { profile, cwd: root }, body, { timeoutMs: 10_000 }));
  /** A configuration write of the Cell `profile`; a refusal throws as the route answers it (refusedWrite). */
  const write = async (profile: string, input: ConfigWriteInput) => {
    try { await writeConfig(pf, { profile, cwd: root }, input, { timeoutMs: editTimeoutMs }); }
    catch (error) { throw refusedWrite(error, profile); }
  };

  function save(next: Entry[], gone: Tombstone[] = damaged ? [] : deleted): void {
    const text = `${JSON.stringify({ version: 1, workspaces: next, ...(gone.length ? { deleted: gone } : {}) }, null, 2)}\n`;
    if (damaged) {
      // Keep the damaged bytes for inspection; the registry restarts empty.
      try { moveAside(file, now()); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpError(503, saveFailed); }
      damaged = false;
    }
    try { writeFileAtomic(file, text); }
    catch { throw new HttpError(503, saveFailed); }
    entries = next;
    deleted = gone;
  }

  /** The registry a write starts from: a damaged file counts as empty and is moved aside by save(). */
  function current(): Entry[] {
    return damaged ? [] : entries;
  }

  /** pf's Cells and their mappings; `fresh` (before a write) never shares a read that started earlier (cells.ts). */
  async function readPf(fresh: boolean): Promise<PfView> {
    const [listed, defaultCell] = await Promise.all([settled(readRegistry(pf, root, fresh)), builtin?.()]);
    // The default Cell as the built-in AIHub (with its state) or pf's unset placeholder; any other Cell has no mark.
    const mark = (profile: string) => profile !== 'default' ? {}
      : defaultCell?.identity === 'builtin' ? { builtin: defaultCell.state === 'unsupported' ? 'unknown' as const : defaultCell.state }
      : defaultCell?.identity === 'placeholder' ? { placeholder: true as const } : {};
    if (listed instanceof PfRefusal) return { unavailable: `无法读取 AIHub 列表（${failure(listed)}）` };
    const registry = cellRows(listed);
    if (!registry || (nativeInstall !== undefined && registry.length !== (listed.profiles as unknown[]).length)) {
      return { unavailable: '无法读取 AIHub 列表（返回结果无法识别）' };
    }
    const rows = registry.map(({ profile, state }) => ({ profile, state }));
    const configs = await Promise.all(rows.map(row => writableState(row.state) ? readCell(row.profile, fresh) : undefined));
    const cells: CellRef[] = [];
    const mappings: Mapping[] = [];
    rows.forEach((row, index) => {
      const config = configs[index];
      // A Cell whose config cannot be read has unknown mappings: it is marked, never taken as mapping nothing.
      const unreadable = writableState(row.state) && !config;
      cells.push({ ...row, configHash: config?.hash ?? null, ...(unreadable ? { unreadable: true as const } : {}), ...mark(row.profile) });
      mappings.push(...config?.mappings ?? []);
    });
    return { cells, mappings };
  }

  /** One Cell's config; `fresh` unless the page only reads (every check before a write reads anew). */
  async function readCell(profile: string, fresh = true): Promise<CellConfig | undefined> {
    const result = await settled(readCellConfig(pf, root, profile, fresh));
    return result instanceof PfRefusal ? undefined : cellConfig(result, profile);
  }

  /** pf's cells and mappings, shared for 10 s; `fresh` (every check before a write) bypasses and refreshes the cache. */
  function view(fresh = false): Promise<PfView> {
    if (!fresh && cached && now() - cached.at < cacheMs) return cached.view;
    const pending = readPf(fresh);
    cached = { at: now(), view: pending };
    return pending;
  }

  function invalidate(): void { cached = undefined; }

  function bindingsOf(pfView: PfView, path: string): Binding[] {
    return 'unavailable' in pfView ? [] : pfView.mappings.filter(row => row.path === path).map(({ profile, projects }) => ({ profile, projects }));
  }

  function toWorkspace(pfView: PfView, entry: Entry): Workspace {
    return { path: entry.path, name: entry.name, bindings: bindingsOf(pfView, entry.path), ...(entry.disabled ? { disabled: true } : {}) };
  }

  /** The registered name of a directory, or null. */
  function nameOf(path: string): string | null {
    return current().find(entry => entry.path === path)?.name ?? null;
  }

  /** The projects of `projects` this Cell maps to a directory other than `path`. */
  function conflictsOf(pfView: { mappings: Mapping[] }, path: string, profile: string, projects: readonly string[]): BindingConflict[] {
    return pfView.mappings.filter(row => row.profile === profile && row.path !== path).flatMap(row => row.projects
      .filter(project => projects.includes(project)).map(project => ({ profile, project, path: row.path, name: nameOf(row.path) })));
  }

  /** pf's text of a refused mapping write, in the owner's words when pf refused a project the Cell maps elsewhere. */
  function takenBy(detail: string, profile: string): BindingConflict | undefined {
    const hit = pfTaken.exec(detail);
    return hit ? { profile, project: hit[1], path: hit[2], name: nameOf(hit[2]) } : undefined;
  }

  function registry(): Entry[] {
    if (damaged) throw new HttpError(503, damagedRegistry);
    return entries;
  }

  async function index(fresh = false): Promise<WorkspaceIndex> {
    registry();
    const pfView = await view(fresh);
    const list = registry();
    if ('unavailable' in pfView) {
      return { root, hostRoot, workspaces: list.map(entry => toWorkspace(pfView, entry)), unregistered: [], cells: [], unavailable: pfView.unavailable };
    }
    return {
      root, hostRoot, workspaces: list.map(entry => toWorkspace(pfView, entry)),
      unregistered: pfView.mappings.filter(row => (nativeInstall === undefined
        ? row.path !== root && contains(root, row.path) : !protectedPath(row.path)) && !list.some(entry => entry.path === row.path)),
      cells: pfView.cells,
    };
  }

  function entryOf(path: unknown): Entry {
    const entry = typeof path === 'string' ? registry().find(row => row.path === path) : undefined;
    if (!entry) throw new HttpError(404, '未登记的工作空间。');
    return entry;
  }

  async function init(path: string, profile: string | null): Promise<InitResult> {
    const result = await settled(pf.local('init', { ...(profile ? { profile } : {}), cwd: path }, cli => initWorkspace(cli, { dir: path }),
      { timeoutMs: editTimeoutMs }));
    if (result instanceof PfRefusal) return { ok: false, profile, error: failure(result) };
    const doc = record(wireDoc(result.doc));
    const memoryPolicy = doc?.memory_policy;
    const notesFile = doc?.notes_path;
    if ((memoryPolicy !== 'inserted' && memoryPolicy !== 'unchanged' && memoryPolicy !== 'unmapped') ||
        typeof notesFile !== 'string' || !notesFile || notesFile.length > 256) {
      return { ok: false, profile, error: '初始化返回了无法识别的结果。' };
    }
    return { ok: true, profile, notesFile, memoryPolicy };
  }

  async function exclusive<T>(task: () => Promise<T>): Promise<T> {
    if (writing) throw new HttpError(409, '已有一项工作空间操作正在进行。');
    writing = true;
    try { return await task(); }
    finally { writing = false; }
  }

  /** Whether the workstation may write a folder (and enter it); a folder it cannot is listed and refused as read-only. */
  const writable = (path: string) => access(path, constants.W_OK | constants.X_OK).then(() => true, () => false);

  /**
   * GET /api/workspaces/folders: the root's first-level real folders (readdir never follows a symlink), without dot
   * folders, registered ones and names the registry cannot take; at most 500, by name.
   */
  async function folders(): Promise<WorkspaceFolders> {
    const list = current();
    let dirents;
    try { dirents = await readdir(root, { withFileTypes: true }); }
    catch { throw new HttpError(503, '无法读取主机根目录。'); }
    const names = dirents.filter(entry => entry.isDirectory() && validFolder(entry.name) && validPath(join(root, entry.name)) &&
      !list.some(row => row.path === join(root, entry.name))).map(entry => entry.name).sort();
    const pfView = await view();
    const keyed = [...list.map(entry => entry.path), ...('unavailable' in pfView ? [] : pfView.mappings.map(row => row.path))];
    const listed = await Promise.all(names.slice(0, maxEntries).map(async (name): Promise<WorkspaceFolder> => {
      const path = join(root, name);
      if (keyed.some(other => other !== path && contains(path, other))) return { name, state: 'contains' };
      return { name, state: await writable(path) ? 'free' : 'readonly' };
    }));
    return { folders: listed, truncated: names.length > maxEntries };
  }

  /**
   * Whether each project can be read through the Cell (`pf projects get`), a few at a time; 503 when no station or
   * AIHub answers, whichever the first such project met.
   */
  async function readableProjects(profile: string, names: readonly string[]): Promise<{ name: string; ok: boolean }[]> {
    const results = await mapLimited(names, projectChecks, project => read('projects get', profile, ctx => projectsGet(ctx, { project })));
    for (const result of results) {
      if (result instanceof PfRefusal && (result.code === 'DAEMON-410' || result.code === 'DAEMON-503')) throw new HttpError(503, result.detail);
    }
    return names.map((name, index) => ({ name, ok: !(results[index] instanceof PfRefusal) }));
  }

  /**
   * Every binding's Cell must be writable and readable, no project may be one the Cell maps to another directory, and
   * each project must be readable through the Cell; else 422 naming each, nothing written.
   */
  async function checkBindings(pfView: PfView, path: string, wanted: Binding[]): Promise<void> {
    if (!wanted.length) return;
    if ('unavailable' in pfView) throw new HttpError(503, pfView.unavailable);
    const problems: string[] = [];
    for (const { profile, projects } of wanted) {
      const cell = pfView.cells.find(row => row.profile === profile);
      if (!writableCell(cell)) { problems.push(`AIHub ${profile} 当前不可写。`); continue; }
      if (cell?.unreadable) { problems.push(`当前无法读取 AIHub ${profile} 的配置。`); continue; }
      const block = builtinBlock(cell);
      if (block) { problems.push(block); continue; }
      problems.push(...conflictsOf(pfView, path, profile, projects).map(conflictText));
      const missing = (await readableProjects(profile, projects)).filter(check => !check.ok).map(check => check.name);
      if (missing.length) problems.push(`无法通过 AIHub ${profile} 读取项目 ${missing.join('、')}。`);
    }
    if (problems.length) throw new HttpError(422, `${problems.join('\n')}\n未做任何更改。`);
  }

  /** Maps the new workspace in one Cell: `config set` with the hash the service reads just before. A failure is pf's text. */
  async function writeBinding(path: string, { profile, projects }: Binding): Promise<BindingError | undefined> {
    const config = await readCell(profile);
    if (!config) return { profile, error: configUnreadable };
    const written = await settled(writeConfig(pf, { profile, cwd: root },
      { set: true, key: `[workspace."${path}"]`, value: `projects=${projects.join(',')}`, expectHash: config.hash }, { timeoutMs: editTimeoutMs }));
    if (!(written instanceof PfRefusal)) return;
    const taken = takenBy(written.detail, profile);
    if (taken) return { profile, error: conflictText(taken) };
    return { profile, error: written.detail, ...(written.code ? { code: written.code } : {}) };
  }

  /**
   * POST /api/workspaces {name, create, bindings}: every check comes first (the name, the folder, nesting, each
   * binding's Cell and projects) and a refusal changes nothing. Then the folder is made (create, 0750), registered,
   * each binding written (a failure lands in bindingErrors and keeps the registration), and pf init runs once per Cell
   * that maps the folder, or once without --profile when none does.
   */
  async function add(body: Data, verify: () => void) {
    const { name, create } = body;
    if (Object.keys(body).sort().join(',') !== 'bindings,create,name' || typeof create !== 'boolean') {
      throw new HttpError(400, '需要 name、create 与 bindings。');
    }
    if (!validFolder(name) || !validPath(join(root, name))) {
      throw new HttpError(400, '名称须为 1–64 个字符，不含斜杠、反斜杠、引号或控制字符，也不能以 . 开头。');
    }
    const wanted = requestedBindings(body.bindings);
    const path = join(root, name);
    return exclusive(async () => {
      const existing = await lstat(path).catch(() => undefined);
      if (create && existing) throw new HttpError(409, '已存在同名文件夹或文件。');
      if (!create) {
        if (!existing) throw new HttpError(409, '文件夹不存在。');
        if (existing.isSymbolicLink()) throw new HttpError(403, '工作空间不能是符号链接。');
        if (!existing.isDirectory()) throw new HttpError(409, '该路径不是文件夹。');
        if (!await writable(path)) throw new HttpError(403, '主机对该文件夹没有写权限。');
      }
      const list = current();
      const known = list.find(entry => entry.path === path);
      if (known) throw new HttpError(409, known.disabled ? '该文件夹已登记为工作空间（已停用，可在「设置 → 工作空间」启用）。' : '该文件夹已登记为工作空间。');
      if (list.some(entry => nested(entry.path, path))) throw new HttpError(409, '工作空间不能与已登记的工作空间互相嵌套。');
      if (list.length >= maxWorkspaces) throw new HttpError(409, `最多登记 ${maxWorkspaces} 个工作空间。`);
      const pfView = await view(true);
      if (!('unavailable' in pfView) && pfView.mappings.some(row => nested(row.path, path))) {
        throw new HttpError(409, '工作空间不能与 AIHub 已映射的目录互相嵌套。');
      }
      await checkBindings(pfView, path, wanted);
      verify();
      if (create) {
        try { await mkdir(path, { mode: 0o750 }); }
        catch (error) {
          throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? new HttpError(409, '已存在同名文件夹或文件。') : new HttpError(503, '无法创建文件夹。');
        }
        // mkdir's mode is masked by the umask (an older stage 1's 077 leaves 0700): set 0750 explicitly, so the host
        // user's group can read the folder on the host.
        try { await chmod(path, 0o750); }
        catch {
          await rmdir(path).catch(() => undefined);
          throw new HttpError(503, '无法创建文件夹。');
        }
      }
      const entry = { path, name, addedAt: new Date(now()).toISOString() };
      // A deleted workspace's sessions in this folder belong to the new workspace from now on.
      try { save([...list, entry], (damaged ? [] : deleted).filter(row => row.path !== path && !nested(row.path, path))); }
      catch (error) {
        // The folder this request made is still empty: it goes again, so the refusal leaves nothing behind.
        if (create) await rmdir(path).catch(() => undefined);
        throw error;
      }
      const bindingErrors: BindingError[] = [];
      for (const binding of wanted) {
        const error = await writeBinding(path, binding);
        if (error) bindingErrors.push(error);
      }
      const mapped = 'unavailable' in pfView ? [] : pfView.mappings.filter(row => row.path === path).map(row => row.profile);
      const bound = wanted.map(binding => binding.profile).filter(profile => !bindingErrors.some(error => error.profile === profile));
      const profiles = [...new Set([...mapped, ...bound])];
      const results: InitResult[] = [];
      for (const profile of profiles.length ? profiles : [null]) results.push(await init(path, profile));
      invalidate();
      const after = wanted.length ? await view(true) : pfView;
      return { workspace: toWorkspace(after, entry), init: results, ...(bindingErrors.length ? { bindingErrors } : {}) };
    });
  }

  function nativeDirectory(path: string) {
    const checkProtected = (candidate: string) => {
      if (protectedPath(candidate)) throw new HttpError(403, '不能登记或注销受保护的目录。');
    };
    checkProtected(path);
    try {
      const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(realpathSync.native(path, { encoding: 'buffer' }));
      checkProtected(canonical);
      const stat = statSync(canonical, { bigint: true });
      if (stat.isDirectory()) return { path: canonical, dev: stat.dev, ino: stat.ino };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new HttpError(403, '主机无法访问该目录。');
      }
    }
    throw new HttpError(409, '目录不存在或无法确认。');
  }

  function sameDirectory(before: ReturnType<typeof nativeDirectory>, after: ReturnType<typeof nativeDirectory>): boolean {
    return before.path === after.path && before.dev === after.dev && before.ino === after.ino;
  }

  function checkNativeEntry(path: string) {
    const dir = nativeDirectory(path);
    if (dir.path !== path) throw new HttpError(409, '目录已变，请确认真实路径。');
    return dir;
  }

  async function registerPath(path: string, verify: () => void) {
    return exclusive(async () => {
      const directory = nativeDirectory(path);
      const canonical = directory.path;
      const name = basename(canonical);
      if (!validPath(canonical) || !validName(name)) throw new HttpError(400, '真实路径或目录名不受支持。');
      const list = current();
      if (list.some(entry => {
        const existing = resolvePath(entry.path);
        return existing === canonical || nested(existing, canonical) || nested(entry.path, canonical);
      })) {
        throw new HttpError(409, '目录已登记或与已登记的工作空间互相嵌套。');
      }
      if (list.length >= maxWorkspaces) throw new HttpError(409, `最多登记 ${maxWorkspaces} 个工作空间。`);
      const pfView = await view(true);
      if ('unavailable' in pfView || mappingBlockers(pfView, true).length) throw new HttpError(503, '无法确认 AIHub 已映射的目录。');
      for (const row of pfView.mappings) {
        const mapped = resolvePath(row.path);
        if (nested(mapped, canonical)) throw new HttpError(409, '工作空间不能与 AIHub 已映射的目录互相嵌套。');
        if (mapped === canonical && row.path !== canonical) throw new HttpError(409, '请先把 AIHub 映射改为真实路径。');
      }
      verify();
      if (!sameDirectory(directory, nativeDirectory(path))) throw new HttpError(409, '目录已变，请重新选择。');
      try { accessSync(canonical, constants.W_OK | constants.X_OK); }
      catch { throw new HttpError(403, '主机对该文件夹没有写权限。'); }
      const entry = { path: canonical, name, addedAt: new Date(now()).toISOString() };
      save([...list, entry], (damaged ? [] : deleted).filter(row => row.path !== canonical && !nested(row.path, canonical)));
      return { workspace: toWorkspace(pfView, entry) };
    });
  }

  async function patch(body: Data, verify: () => void) {
    const keys = Object.keys(body).sort().join(',');
    return exclusive(async () => {
      const list = registry();
      let next: Entry[];
      if (keys === 'name,path') {
        if (!validName(body.name)) throw new HttpError(400, '名称须为 1–64 个字符且不含控制字符。');
        const target = entryOf(body.path);
        next = list.map(entry => entry === target ? { ...entry, name: body.name as string } : entry);
      } else if (keys === 'disabled,path') {
        // 停用 and 启用 change the registry only: pf keeps mapping the folder and the folder stays.
        if (typeof body.disabled !== 'boolean') throw new HttpError(400, 'disabled 须为 true 或 false。');
        const target = entryOf(body.path);
        next = list.map(entry => entry === target ? withDisabled(entry, body.disabled as boolean) : entry);
      } else if (keys === 'order') {
        const order = body.order;
        if (!Array.isArray(order) || order.length !== list.length || new Set(order).size !== order.length ||
            !order.every(path => list.some(entry => entry.path === path))) {
          throw new HttpError(400, 'order 须恰好列出每个已登记的工作空间一次。');
        }
        next = order.map(path => list.find(entry => entry.path === path)!);
      } else throw new HttpError(400, '需要 {path, name}、{path, disabled} 或 {order}。');
      verify();
      save(next);
      return index();
    });
  }

  /** One Cell's local work items on the projects it maps to `row.path`: any job record holds the folder (a capsule in it). */
  async function heldWork(row: Mapping): Promise<string[]> {
    const status = await read('ops status', row.profile, ctx => opsStatus(ctx));
    const jobs = status instanceof PfRefusal ? undefined : record(jsonOf(status))?.jobs;
    if (status instanceof PfRefusal || (jobs !== null && !Array.isArray(jobs))) {
      return [`无法读取 AIHub ${row.profile} 的本地工单（${failure(status)}），暂不${nativeInstall === undefined ? '删除' : '注销'}。`];
    }
    // A job record without its slug has an unknown project: it holds the folder too.
    const held = (jobs ?? []).flatMap(raw => {
      const job = record(raw);
      const slug = typeof job?.slug === 'string' ? job.slug : '';
      const id = typeof job?.work_item_id === 'string' ? job.work_item_id : '未知工单';
      const project = slug.split('#')[0];
      return !project || row.projects.includes(project) ? [slug || id] : [];
    });
    return held.length ? [`AIHub ${row.profile} 有在途工单 ${held.slice(0, 5).join('、')}${held.length > 5 ? ` 等 ${held.length} 个` : ''}，请先处理或取消。`] : [];
  }

  /** A capsule with only artifacts/ and capsule.json is pruned and no longer holds its workspace. */
  async function capsulesOf(path: string): Promise<{ pruned: number; live: string[] } | undefined> {
    const dir = join(path, 'capsules');
    const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : undefined);
    if (nativeInstall !== undefined && stat?.isSymbolicLink()) return;
    if (stat === null || stat?.isDirectory() === false) return { pruned: 0, live: [] };
    if (!stat) return;
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
    let pruned = 0;
    const live: string[] = [];
    for (const item of items) {
      if (nativeInstall !== undefined && item.isSymbolicLink()) { live.push(item.name); continue; }
      if (!item.isDirectory()) continue;
      const inside = await readdir(join(dir, item.name)).catch(() => undefined);
      if (inside?.every(name => name === 'artifacts' || name === 'capsule.json')) pruned++;
      else live.push(item.name);
    }
    return { pruned, live };
  }

  function mappingBlockers(pfView: PfView, ignoreRemoved = false): string[] {
    if ('unavailable' in pfView) return [`${pfView.unavailable}，无法确认此目录的映射。`];
    return pfView.cells.flatMap(cell => ignoreRemoved && cell.state === 'removed' ? [] : !writableCell(cell)
      ? [`AIHub ${cell.profile} 当前不可用（${cell.state}），无法确认它是否映射此目录。`]
      : cell.unreadable ? [`无法读取 AIHub ${cell.profile} 的配置，无法确认它是否映射此目录。`] : []);
  }

  function capsuleBlockers(capsules: Awaited<ReturnType<typeof capsulesOf>>): string[] {
    if (!capsules) return ['无法读取此目录的 capsules。'];
    if (!capsules.live.length) return [];
    const named = capsules.live.slice(0, 5).join('、') + (capsules.live.length > 5 ? ' 等' : '');
    return [`有 ${capsules.live.length} 个未精简的 capsule（${named}），请先处理或取消对应工单，或运行 pf doctor --prune-capsules。`];
  }

  function forget(entry: Entry): void {
    const tombstone = { path: entry.path, name: entry.name, deletedAt: new Date(now()).toISOString() };
    save(registry().filter(row => row.path !== entry.path), [...deleted.filter(row => row.path !== entry.path), tombstone].slice(-maxDeleted));
  }

  async function deregisterPath(path: string, verify: () => void) {
    return exclusive(async () => {
      if (protectedPath(path)) throw new HttpError(403, '不能登记或注销受保护的目录。');
      const entry = entryOf(path);
      const directory = checkNativeEntry(path);
      const pfView = await view(true);
      const blockers = mappingBlockers(pfView, true);
      if (!('unavailable' in pfView)) {
        for (const row of pfView.mappings) {
          const mapped = resolvePath(row.path);
          if (mapped === path || nested(mapped, path)) blockers.push(...await heldWork(row));
        }
      }
      blockers.push(...capsuleBlockers(await capsulesOf(path)));
      verify();
      if (!sameDirectory(directory, checkNativeEntry(path))) throw new HttpError(409, '目录已变，请确认真实路径。');
      blockers.push(...activity?.busy(path) ?? []);
      if (blockers.length) throw new HttpError(409, blockers.join('\n'), { blockers });
      const sessions = activity?.sessions(path) ?? 0;
      forget(entry);
      return { deregistered: true, sessions };
    });
  }

  /**
   * What deleting `entry` would do, and every reason it cannot now. The mappings are unknown while pf cannot be read,
   * a Cell is not serving or degraded, or its config cannot be read; a mapping Cell's local work item on these
   * projects, a live capsule, a running session or a terminal in the folder hold it. `configs`: each mapping Cell's
   * config as read here, whose hash the delete's first write carries.
   */
  async function planDelete(entry: Entry, pfView: PfView): Promise<{ plan: WorkspaceDeletePlan; configs: Map<string, CellConfig> }> {
    const blockers = mappingBlockers(pfView);
    const configs = new Map<string, CellConfig>();
    const mapped = 'unavailable' in pfView ? [] : pfView.mappings.filter(row => row.path === entry.path);
    if (!('unavailable' in pfView)) {
      for (const row of mapped) {
        const config = await readCell(row.profile);
        if (!config) { blockers.push(`无法读取 AIHub ${row.profile} 的配置。`); continue; }
        configs.set(row.profile, config);
        const unaddressable = config.declared(entry.path).filter(name => name.includes('.'));
        if (unaddressable.length) {
          blockers.push(`AIHub ${row.profile} 的项目名 ${unaddressable.join('、')} 含「.」，无法自动移除其记忆策略，请先手动删除。`);
        }
        blockers.push(...await heldWork(row));
      }
    }
    const capsules = await capsulesOf(entry.path);
    blockers.push(...capsuleBlockers(capsules));
    blockers.push(...activity?.busy(entry.path) ?? []);
    if (entry.path === root || !contains(root, entry.path)) blockers.push('此目录不在主机根目录内，不能删除。');
    const stat = await lstat(entry.path).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : undefined);
    if (stat === undefined) blockers.push('无法读取此目录。');
    else if (stat?.isSymbolicLink()) blockers.push('工作空间是符号链接，不能删除。');
    else if (stat && !stat.isDirectory()) blockers.push('此路径不是文件夹。');
    return { configs, plan: {
      path: entry.path, name: entry.name, bindings: mapped.map(({ profile, projects }) => ({ profile, projects })),
      expect: Object.fromEntries([...configs].map(([profile, config]) => [profile, config.hash])),
      sessions: activity?.sessions(entry.path) ?? 0, capsules: capsules?.pruned ?? 0, blockers,
    } };
  }

  /** GET /api/workspaces/delete?path=: the delete's plan, for its confirmation. */
  async function deletePreview(url: URL): Promise<WorkspaceDeletePlan> {
    const paths = url.searchParams.getAll('path');
    if (paths.length !== 1 || [...url.searchParams.keys()].some(key => key !== 'path')) throw new HttpError(400, '需要一个 path。');
    const entry = entryOf(paths[0]);
    return (await planDelete(entry, await view(true))).plan;
  }

  /**
   * POST /api/workspaces/delete {path, confirmName, expect}: deletes a workspace for good. Every check comes first
   * (the typed name, the plan's blockers, each mapping Cell's config hash against `expect`) and a refusal changes
   * nothing. Then the workspace is disabled, so no session starts in it; each Cell that maps it drops the path's
   * memory_policy tables and unsets its section (one CAS chain per Cell, starting at `expect`); the folder is
   * removed; last, the registration goes and the workspace is remembered as deleted, its sessions read-only history.
   * A failure stops there with the workspace still registered (disabled): deleting again skips the Cells already
   * unmapped and a folder already gone.
   */
  async function hardDelete(body: Data, verify: () => void) {
    const { path, confirmName } = body;
    const expect = record(body.expect);
    if (Object.keys(body).sort().join(',') !== 'confirmName,expect,path' || typeof confirmName !== 'string' || !expect ||
        !Object.entries(expect).every(([profile, hash]) => profilePattern.test(profile) && typeof hash === 'string' && hashPattern.test(hash))) {
      throw new HttpError(400, '需要 path、confirmName 与 expect。');
    }
    return exclusive(async () => {
      const entry = entryOf(path);
      if (confirmName !== entry.name) throw new HttpError(400, '输入的名称与工作空间名称不一致，未删除。');
      const { plan, configs } = await planDelete(entry, await view(true));
      if (plan.blockers.length) throw new HttpError(409, plan.blockers.join('\n'), { blockers: plan.blockers });
      const changed = Object.keys(plan.expect).filter(profile => expect[profile] !== plan.expect[profile]);
      if (changed.length) throw new HttpError(409, `AIHub ${changed.join('、')} 的配置已变，请刷新后重试。`, { code: 'CORE-409' });
      verify();
      if (!entry.disabled) save(registry().map(row => row === entry ? withDisabled(row, true) : row));
      // A session started while the plan read pf: disabling stops new ones, this catches one that slipped in.
      const busy = activity?.busy(entry.path) ?? [];
      if (busy.length) {
        if (!entry.disabled) save(registry().map(row => row.path === entry.path ? withDisabled(row, false) : row));
        throw new HttpError(409, busy.join('\n'), { blockers: busy });
      }
      const kept = '工作空间已停用并保留登记，处理后可重新删除。';
      try {
        for (const [profile, config] of configs) {
          let hash = config.hash;
          for (const name of config.declared(entry.path)) hash = await dropPolicy(profile, entry.path, name, hash);
          await write(profile, { set: false, key: `[workspace."${entry.path}"]`, expectHash: hash });
        }
      } catch (error) {
        throw error instanceof HttpError ? new HttpError(error.status, `${error.message}\n${kept}`, error.extra) : error;
      } finally { invalidate(); }
      // The plan saw no symlink here; rm never follows one below.
      try { await rm(entry.path, { recursive: true, force: true }); }
      catch { throw new HttpError(503, `已解除 AIHub 映射，但无法删除目录。${kept}`); }
      forget(entry);
      return { deleted: true, sessions: plan.sessions };
    });
  }

  async function initRoute(body: Data, verify: () => void) {
    const { path, profile } = body;
    if (Object.keys(body).length !== 2 || (profile !== null && (typeof profile !== 'string' || !profilePattern.test(profile)))) {
      throw new HttpError(400, '需要 path 与 profile（AIHub 名或 null）。');
    }
    return exclusive(async () => {
      const entry = entryOf(path);
      if (profile !== null) {
        const pfView = await view(true);
        if ('unavailable' in pfView || !writableCell(pfView.cells.find(cell => cell.profile === profile))) {
          throw new HttpError(409, '该 AIHub 当前不可写。');
        }
      }
      verify();
      if (nativeInstall !== undefined) checkNativeEntry(entry.path);
      const result = await init(entry.path, profile);
      invalidate();
      return { init: result };
    });
  }

  async function candidates(url: URL) {
    const profile = url.searchParams.get('profile');
    if (url.searchParams.getAll('profile').length !== 1 || [...url.searchParams.keys()].some(key => key !== 'profile') ||
        !profile || !profilePattern.test(profile)) {
      throw new HttpError(400, '需要一个有效的 AIHub 名。');
    }
    // The built-in AIHub not running has no list to give: the page greys it with its reason.
    const cell = profile === 'default' ? await builtin?.() : undefined;
    if (cell?.identity === 'builtin' && cell.state !== 'unsupported' && builtinDown.has(cell.state)) return { candidates: null, reason: 'stopped' };
    const result = await read('projects list', profile, ctx => projectsList(ctx, {}));
    const listed = result instanceof PfRefusal ? undefined : record(jsonOf(result))?.items;
    if (Array.isArray(listed)) {
      const items = listed as unknown[];
      return { candidates: items.flatMap(raw => {
        const item = record(raw);
        if (!item || typeof item.name !== 'string' || !projectPattern.test(item.name) || item.status === 'deactivated') return [];
        const description = typeof item.description === 'string' && item.description ? item.description.slice(0, 512) : undefined;
        return [{ name: item.name, ...(description ? { description } : {}) }];
      }) };
    }
    return { candidates: null, reason: 'unavailable' };
  }

  /**
   * A pf refusal of a config write in Cell `profile`, as the route answers it: pf's own text, marked as pf's; a
   * project the Cell maps elsewhere reads in the owner's words, with the conflict.
   */
  function refusedWrite(error: unknown, profile: string): unknown {
    if (!(error instanceof PfRefusal)) return error;
    const taken = takenBy(error.detail, profile);
    if (taken) return new HttpError(409, conflictText(taken), { conflicts: [taken] });
    return pfHttpError(error, error.detail, { extra: { source: 'pf' } });
  }

  /**
   * Removes one `[memory_policy."<path>".<entry>]` table from a Cell's file: pf drops a table with its last list, and
   * each write is a CAS on the hash the previous one left. Answers the file's hash afterwards.
   */
  async function dropPolicy(profile: string, path: string, entry: string, expected: string): Promise<string> {
    let hash = expected;
    for (const list of ['record', 'skip']) {
      await write(profile, { set: false, key: `memory_policy.${entry}.${list}`, workspace: path, expectHash: hash });
      const after = await readCell(profile);
      if (!after) throw new HttpError(503, `已移除 ${entry} 记忆策略的一部分，但随后无法读取该 AIHub 的配置；请刷新后重试。`);
      hash = after.hash;
      if (!after.declared(path).includes(entry)) return hash;
    }
    throw new HttpError(502, `未能移除 ${entry} 的记忆策略。`);
  }

  /**
   * PUT /api/workspaces/binding {path, profile, projects, expectHash, release?}: one Cell's projects for a workspace.
   * A project the Cell maps to another directory is refused up front (409 with `conflicts`) unless `release` names
   * that directory: it then gives the project up first — it keeps its other projects, or its mapping goes with its
   * memory_policy tables (a Cell may end up with no mapping: unbound) — and the project is mapped here after. Each
   * step is its own pf write, so a failure after a release leaves the project unmapped, never held twice.
   */
  async function bind(body: Data, verify: () => void) {
    const { path, profile, projects, expectHash, release } = body;
    const keys = Object.keys(body).sort().join(',');
    if ((keys !== 'expectHash,path,profile,projects' && keys !== 'expectHash,path,profile,projects,release') ||
        typeof profile !== 'string' || !profilePattern.test(profile) ||
        typeof expectHash !== 'string' || !hashPattern.test(expectHash) || !Array.isArray(projects) || projects.length > 64 ||
        new Set(projects).size !== projects.length || !projects.every(name => typeof name === 'string' && projectPattern.test(name)) ||
        (release !== undefined && (!Array.isArray(release) || !release.length || release.length > 64 || !release.every(validPath)))) {
      throw new HttpError(400, '需要 path、profile、projects（不重复的项目名）与 expectHash，以及可选的 release（目录列表）。');
    }
    const names = projects as string[];
    const releasing = (release ?? []) as string[];
    return exclusive(async () => {
      const entry = entryOf(path);
      const pfView = await view(true);
      const cell = 'unavailable' in pfView ? undefined : pfView.cells.find(row => row.profile === profile);
      if (!writableCell(cell)) throw new HttpError(409, '该 AIHub 当前不可写。');
      if (cell?.unreadable) throw new HttpError(409, configUnreadable);
      // Unbinding needs no AIHub; binding reads each project through it.
      const block = names.length ? builtinBlock(cell) : undefined;
      if (block) throw new HttpError(409, block);
      const conflicts = 'unavailable' in pfView ? [] : conflictsOf(pfView, entry.path, profile, names);
      const held = conflicts.filter(conflict => !releasing.includes(conflict.path));
      if (held.length) throw new HttpError(409, held.map(conflictText).join('\n'), { conflicts: held });
      // Every project must be readable through this Cell before anything is written.
      const checks = await readableProjects(profile, names);
      verify();
      if (checks.some(check => !check.ok)) throw new HttpError(422, '有项目无法通过该 AIHub 读取，未写入配置。', { projects: checks });
      // pf refuses a whole file that keeps a memory_policy table for a path or project it no longer maps, so the
      // tables an edit orphans go first: all of them when a mapping goes, else those of the dropped projects.
      const config = await readCell(profile);
      if (!config) throw new HttpError(503, configUnreadable);
      const orphans = (at: string, keep: readonly string[]) => config.mappings.some(row => row.path === at)
        ? config.declared(at).filter(name => !keep.length || (name !== 'default' && !keep.includes(name))) : [];
      const releases = [...new Set(conflicts.map(conflict => conflict.path))].map(at => {
        const rest = config.mappings.find(row => row.path === at)?.projects.filter(name => !names.includes(name)) ?? [];
        return { path: at, rest, dropped: orphans(at, rest) };
      });
      const orphaned = orphans(entry.path, names);
      const unaddressable = [...orphaned, ...releases.flatMap(item => item.dropped)].filter(name => name.includes('.'));
      if (unaddressable.length) {
        throw new HttpError(409, `项目名 ${[...new Set(unaddressable)].join('、')} 含「.」，无法自动移除其记忆策略，请先手动删除。`);
      }
      verify();
      if (nativeInstall !== undefined) checkNativeEntry(entry.path);
      const section = (at: string) => `[workspace."${at}"]`;
      const map = (at: string, keep: readonly string[], hash: string) => write(profile, keep.length
        ? { set: true, key: section(at), value: `projects=${keep.join(',')}`, expectHash: hash }
        : { set: false, key: section(at), expectHash: hash });
      let hash = expectHash;
      try {
        for (const item of releases) {
          for (const name of item.dropped) hash = await dropPolicy(profile, item.path, name, hash);
          await map(item.path, item.rest, hash);
          const after = await readCell(profile);
          if (!after) throw new HttpError(503, `已从 ${nameOf(item.path) ?? item.path} 解绑，但随后无法读取该 AIHub 的配置；请刷新后重试。`);
          hash = after.hash;
        }
        try {
          for (const name of orphaned) hash = await dropPolicy(profile, entry.path, name, hash);
          await map(entry.path, names, hash);
        } catch (error) {
          // The released directories gave their projects up already: saying so keeps the next step obvious.
          if (!releases.length || !(error instanceof HttpError)) throw error;
          const from = releases.map(item => nameOf(item.path) ?? item.path).join('、');
          throw new HttpError(error.status, `已从工作空间 ${from} 解绑，但绑到这里失败：${error.message}\n可直接重试保存。`, error.extra);
        }
      } finally { invalidate(); }
      // A mapped workspace gets its default memory_policy block in this Cell's file.
      if (names.length && nativeInstall !== undefined) checkNativeEntry(entry.path);
      const result = names.length ? await init(entry.path, profile) : null;
      invalidate();
      const after = await view(true);
      verify();
      // The Cell's hash after the write: the next write of the same page carries it.
      const configHash = 'unavailable' in after ? null : after.cells.find(row => row.profile === profile)?.configHash ?? null;
      return { workspace: toWorkspace(after, entry), init: result, configHash };
    });
  }

  const handle: RouteHandler = async (req, res, url, { verify, origin }) => {
    const matched = route.exec(url.pathname);
    if (!matched) return false;
    const sub = matched[1];
    const method = req.method;
    const nativeWrite = isNativeWrite(sub);
    // The old folder add/delete belong to Kiri until its station entry retires.
    if ((nativeWrite && nativeInstall === undefined) || (nativeInstall !== undefined &&
        (sub === 'delete' || sub === 'folders' || (!sub && method === 'POST')))) throw new HttpError(404, 'Not found.');
    const noQuery = () => { if (url.search) throw new HttpError(400, '此接口不接受查询参数。'); };
    let result: Data;
    if (nativeWrite && method === 'POST') {
      // Station admits only an owner session on the page listener; no step/task token is a host login.
      const sent = req.headersDistinct.origin;
      if (sent?.length !== 1 || sent[0] !== origin.origin) throw new HttpError(403, '需要与页面一致的 Origin。');
      try {
        noQuery();
        const body = await readJson(req, 16 * 1024);
        verify();
        if (Object.keys(body).length !== 1 || !validPath(body.path)) throw new HttpError(400, '需要绝对目录 path。');
        result = await (sub === 'register' ? registerPath : deregisterPath)(body.path, verify);
      } catch (error) {
        if (error instanceof HttpError && error.status < 500) {
          throw new HttpError(error.status, error.message, { ...error.extra, accepted: false });
        }
        throw error;
      }
    } else if (!sub && method === 'GET') { noQuery(); result = await index(); }
    else if (!sub && method === 'POST') { noQuery(); const body = await readJson(req, 64 * 1024); verify(); result = await add(body, verify); }
    else if (!sub && method === 'PATCH') { noQuery(); const body = await readJson(req, 320 * 1024); verify(); result = await patch(body, verify); }
    else if (sub === 'folders' && method === 'GET') { noQuery(); result = await folders(); }
    else if (sub === 'init' && method === 'POST') { noQuery(); const body = await readJson(req, 16 * 1024); verify(); result = await initRoute(body, verify); }
    else if (sub === 'projects' && method === 'GET') result = await candidates(url);
    else if (sub === 'binding' && method === 'PUT') { noQuery(); const body = await readJson(req, 320 * 1024); verify(); result = await bind(body, verify); }
    else if (sub === 'delete' && method === 'GET') result = await deletePreview(url);
    else if (sub === 'delete' && method === 'POST') { noQuery(); const body = await readJson(req, 16 * 1024); verify(); result = await hardDelete(body, verify); }
    else throw new HttpError(405, 'Method not allowed.');
    verify();
    json(res, 200, result);
    return true;
  };

  const scope: WorkspaceScope = {
    /** Throws 404 for an unregistered workspace and 503 for a damaged registry; undefined when pf cannot be read. */
    async pairs(workspace?: string) {
      if (workspace !== undefined) entryOf(workspace);
      else registry();
      const pfView = await view();
      if ('unavailable' in pfView) return undefined;
      const targets = registry().filter(entry => workspace === undefined || entry.path === workspace);
      return targets.flatMap(entry => bindingsOf(pfView, entry.path).flatMap(({ profile, projects }) =>
        projects.map((project): Pair => ({ workspace: entry.path, profile, project }))));
    },
  };

  function removedWorkspace(cwd: string): Tombstone | undefined {
    if (damaged || matchWorkspace(entries, cwd)) return;
    const path = matchWorkspace(deleted, cwd);
    return path === undefined ? undefined : deleted.find(row => row.path === path);
  }

  return {
    handle,
    scope,
    /** Drops the cached pf view: the next read lists the Cells and their mappings again (after a Cell add or token change). */
    invalidate,
    /** The registered workspaces, or undefined while the registry file is damaged. */
    registered(): readonly { path: string; name: string }[] | undefined {
      return damaged ? undefined : entries;
    },
    /** The registered workspace containing cwd (or equal to it); a disabled one too, so its sessions stay grouped under it. */
    workspaceOf(cwd: string): string | undefined {
      return damaged ? undefined : matchWorkspace(entries, cwd);
    },
    /** Whether cwd lies in a disabled workspace: no session starts there. */
    disabledAt(cwd: string): boolean {
      const path = damaged ? undefined : matchWorkspace(entries, cwd);
      return Boolean(path && entries.find(entry => entry.path === path)?.disabled);
    },
    /** The removed workspace a historical session belonged to, unless the cwd is registered again. */
    removedWorkspace,
    deletedAt(cwd: string): string | undefined { return removedWorkspace(cwd)?.name; },
    protectedPath,
  };
}
