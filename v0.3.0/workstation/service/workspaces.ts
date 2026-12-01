import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, chmod, lstat, mkdir, readdir, rmdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { contains } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import { runPf } from './pf-run.ts';
import type { PfResult } from './pf-run.ts';
import { matchWorkspace } from './workspace-index.ts';
import type {
  Binding, BindingError, CellRef, CellState, InitResult, Pair, RouteHandler, Workspace, WorkspaceFolder, WorkspaceFolders, WorkspaceIndex,
  WorkspaceScope,
} from './workspace-index.ts';

// The workstation's workspace registry: which directories under the root are
// workspaces, their names and sidebar order. Only this service writes it; the
// Cell/project mappings stay in pf ([workspace."<path>"] per Cell) and are only
// read here, or edited through pf with --expect-hash. The add dialog lists the root's first-level folders and adds
// one (making it first when asked); it never renames or deletes a folder.
const fileName = 'workspaces.json';
const maxWorkspaces = 64;
const maxFileBytes = 512 * 1024;
const maxEntries = 500;
const cacheMs = 10_000;
/** A config write or init waits for the running daemon's reload (pf's own client gives that 120 s), so allow more. */
const editTimeoutMs = 150_000;
const profilePattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
const projectPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const hashPattern = /^(?:[a-f0-9]{64}|absent)$/;
const cellStates = new Set<CellState>(['serving', 'degraded', 'invalid', 'removed', 'pending']);
const route = /^\/api\/workspaces(?:\/(folders|init|projects|binding))?$/;
const damagedRegistry = '工作空间登记表已损坏，下次修改时会重建。';
const saveFailed = '无法保存工作空间登记表。';
const pfMissing = '主机未找到 pf。';
const configUnreadable = '当前无法读取该 AIHub 的配置。';
/** pf keeps at least one workspace per Cell; the default Cell cannot be removed (`pf cell remove` refuses it). */
const lastMapping = (profile: string) => profile === 'default'
  ? '这是 AIHub default 唯一的工作空间，请先为它绑定其他工作空间。'
  : `这是 AIHub ${profile} 唯一的工作空间，请先为它绑定其他工作空间，或移除该 AIHub。`;

type Entry = { path: string; name: string; addedAt: string };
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

const writableCell = (cell: CellRef | undefined) => cell?.state === 'serving' || cell?.state === 'degraded';
const nested = (a: string, b: string) => a !== b && (contains(a, b) || contains(b, a));

function failure(result: PfResult): string {
  if (result.kind === 'missing') return pfMissing;
  if (result.kind === 'refused') return result.code ? `${result.code}: ${result.detail}` : result.detail;
  return '返回结果无法识别。';
}

function fileHash(doc: Data | undefined): string | null {
  const file = record(doc?.file);
  if (file?.exists === false) return 'absent';
  return file?.exists === true && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256) ? file.sha256 : null;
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

function load(path: string): { entries: Entry[]; damaged: boolean } {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], damaged: false };
    return { entries: [], damaged: true };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxFileBytes) return { entries: [], damaged: true };
    const doc = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))));
    const rows = doc?.version === 1 && Array.isArray(doc.workspaces) && doc.workspaces.length <= maxWorkspaces ? doc.workspaces : undefined;
    const entries: Entry[] = [];
    for (const raw of rows ?? []) {
      const row = record(raw);
      if (!row || !validPath(row.path) || row.path === '/' || !validName(row.name) || typeof row.addedAt !== 'string' ||
          row.addedAt.length > 64 || entries.some(entry => entry.path === row.path || nested(entry.path, row.path as string))) {
        return { entries: [], damaged: true };
      }
      entries.push({ path: row.path, name: row.name, addedAt: row.addedAt });
    }
    return rows ? { entries, damaged: false } : { entries: [], damaged: true };
  } catch { return { entries: [], damaged: true }; }
  finally { closeSync(fd); }
}

/** `host`: where the root lives on the machine that runs the workstation (Config.workspaceHost), shown as the index's hostRoot. */
export function createWorkspaces({ pf, root, state, host, now = Date.now }: {
  pf: string; root: string; state: string; host?: string | null; now?: () => number;
}) {
  const hostRoot = host ?? null;
  const file = join(state, fileName);
  const initial = load(file);
  let entries = initial.entries;
  let damaged = initial.damaged;
  let cached: { at: number; view: Promise<PfView> } | undefined;
  let writing = false;

  const run = (args: string[], cwd = root, timeoutMs = 10_000) => runPf(pf, args, { cwd, timeoutMs });

  function save(next: Entry[]): void {
    const text = `${JSON.stringify({ version: 1, workspaces: next }, null, 2)}\n`;
    if (damaged) {
      // Keep the damaged bytes for inspection; the registry restarts empty.
      try { renameSync(file, join(state, `${fileName}.damaged-${now()}-${randomUUID().slice(0, 8)}`)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpError(503, saveFailed); }
      damaged = false;
    }
    const temp = join(state, `.${fileName}.${randomUUID()}`);
    let created = false;
    try {
      const fd = openSync(temp, 'wx', 0o600);
      created = true;
      try {
        writeFileSync(fd, text, 'utf8');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, file);
    } catch {
      if (created) {
        try { rmSync(temp, { force: true }); } catch { /* preserve the write failure */ }
      }
      throw new HttpError(503, saveFailed);
    }
    entries = next;
  }

  /** The registry a write starts from: a damaged file counts as empty and is moved aside by save(). */
  function current(): Entry[] {
    return damaged ? [] : entries;
  }

  async function readPf(): Promise<PfView> {
    const listed = await run(['--json', 'cell', 'list']);
    if (listed.kind !== 'json') return { unavailable: `无法读取 AIHub 列表（${failure(listed)}）` };
    const profiles = record(listed.value)?.profiles;
    if (!Array.isArray(profiles)) return { unavailable: '无法读取 AIHub 列表（返回结果无法识别）' };
    const rows = profiles.flatMap(raw => {
      const row = record(raw);
      const profile = row?.profile;
      const cellState = row?.state as CellState;
      return typeof profile === 'string' && profilePattern.test(profile) && cellStates.has(cellState) ? [{ profile, state: cellState }] : [];
    });
    const configs = await Promise.all(rows.map(row => writableCell({ ...row, configHash: null }) ? readCell(row.profile) : undefined));
    const cells: CellRef[] = [];
    const mappings: Mapping[] = [];
    rows.forEach((row, index) => {
      const config = configs[index];
      // A Cell whose config cannot be read has unknown mappings: it is marked, never taken as mapping nothing.
      const unreadable = writableCell({ ...row, configHash: null }) && !config;
      cells.push({ ...row, configHash: config?.hash ?? null, ...(unreadable ? { unreadable: true as const } : {}) });
      mappings.push(...config?.mappings ?? []);
    });
    return { cells, mappings };
  }

  async function readCell(profile: string): Promise<CellConfig | undefined> {
    const result = await run(['--profile', profile, '--json', 'config', 'list']);
    return result.kind === 'json' ? cellConfig(record(result.value), profile) : undefined;
  }

  /** pf's cells and mappings, shared for 10 s; `fresh` (every check before a write) bypasses and refreshes the cache. */
  function view(fresh = false): Promise<PfView> {
    if (!fresh && cached && now() - cached.at < cacheMs) return cached.view;
    const pending = readPf();
    cached = { at: now(), view: pending };
    return pending;
  }

  function invalidate(): void { cached = undefined; }

  function bindingsOf(pfView: PfView, path: string): Binding[] {
    return 'unavailable' in pfView ? [] : pfView.mappings.filter(row => row.path === path).map(({ profile, projects }) => ({ profile, projects }));
  }

  function toWorkspace(pfView: PfView, entry: Entry): Workspace {
    return { path: entry.path, name: entry.name, bindings: bindingsOf(pfView, entry.path) };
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
      unregistered: pfView.mappings.filter(row => row.path !== root && contains(root, row.path) && !list.some(entry => entry.path === row.path)),
      cells: pfView.cells,
    };
  }

  function entryOf(path: unknown): Entry {
    const entry = typeof path === 'string' ? registry().find(row => row.path === path) : undefined;
    if (!entry) throw new HttpError(404, '未登记的工作空间。');
    return entry;
  }

  async function init(path: string, profile: string | null): Promise<InitResult> {
    const args = profile ? ['--profile', profile, '--json', 'init', path] : ['--json', 'init', path];
    const result = await run(args, path, editTimeoutMs);
    if (result.kind !== 'json') return { ok: false, profile, error: failure(result) };
    const doc = record(result.value);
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

  /** Every binding's Cell must be writable and readable, and each of its projects readable through it; else 422, nothing written. */
  async function checkBindings(pfView: PfView, wanted: Binding[]): Promise<void> {
    if (!wanted.length) return;
    if ('unavailable' in pfView) throw new HttpError(503, pfView.unavailable);
    const problems: string[] = [];
    for (const { profile, projects } of wanted) {
      const cell = pfView.cells.find(row => row.profile === profile);
      if (!writableCell(cell)) { problems.push(`AIHub ${profile} 当前不可写。`); continue; }
      if (cell?.unreadable) { problems.push(`当前无法读取 AIHub ${profile} 的配置。`); continue; }
      const missing: string[] = [];
      for (const name of projects) {
        const result = await run(['--profile', profile, '--json', 'projects', 'get', name]);
        if (result.kind === 'missing') throw new HttpError(503, pfMissing);
        if (result.kind === 'refused' && (result.code === 'DAEMON-410' || result.code === 'DAEMON-503')) throw new HttpError(503, result.detail);
        if (result.kind !== 'json') missing.push(name);
      }
      if (missing.length) problems.push(`无法通过 AIHub ${profile} 读取项目 ${missing.join('、')}。`);
    }
    if (problems.length) throw new HttpError(422, `${problems.join('\n')}\n未做任何更改。`);
  }

  /** Maps the new workspace in one Cell: `config set` with the hash the service reads just before. A failure is pf's text. */
  async function writeBinding(path: string, { profile, projects }: Binding): Promise<BindingError | undefined> {
    const config = await readCell(profile);
    if (!config) return { profile, error: configUnreadable };
    const written = await run(['--profile', profile, '--json', 'config', 'set', `[workspace."${path}"]`, `projects=${projects.join(',')}`,
      '--expect-hash', config.hash], root, editTimeoutMs);
    if (written.kind === 'json') return;
    if (written.kind === 'refused') return { profile, error: written.detail, ...(written.code ? { code: written.code } : {}) };
    return { profile, error: failure(written) };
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
      if (list.some(entry => entry.path === path)) throw new HttpError(409, '该文件夹已登记为工作空间。');
      if (list.some(entry => nested(entry.path, path))) throw new HttpError(409, '工作空间不能与已登记的工作空间互相嵌套。');
      if (list.length >= maxWorkspaces) throw new HttpError(409, `最多登记 ${maxWorkspaces} 个工作空间。`);
      const pfView = await view(true);
      if (!('unavailable' in pfView) && pfView.mappings.some(row => nested(row.path, path))) {
        throw new HttpError(409, '工作空间不能与 AIHub 已映射的目录互相嵌套。');
      }
      await checkBindings(pfView, wanted);
      verify();
      if (create) {
        try { await mkdir(path, { mode: 0o750 }); }
        catch (error) {
          throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? new HttpError(409, '已存在同名文件夹或文件。') : new HttpError(503, '无法创建文件夹。');
        }
        // The station runs with umask 077, which masks mkdir's mode down to 0700: set 0750 explicitly, so the host
        // user's group can read the folder on the host.
        try { await chmod(path, 0o750); }
        catch {
          await rmdir(path).catch(() => undefined);
          throw new HttpError(503, '无法创建文件夹。');
        }
      }
      const entry = { path, name, addedAt: new Date(now()).toISOString() };
      try { save([...list, entry]); }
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

  async function patch(body: Data, verify: () => void) {
    const keys = Object.keys(body).sort().join(',');
    return exclusive(async () => {
      const list = registry();
      let next: Entry[];
      if (keys === 'name,path') {
        if (!validName(body.name)) throw new HttpError(400, '名称须为 1–64 个字符且不含控制字符。');
        const target = entryOf(body.path);
        next = list.map(entry => entry === target ? { ...entry, name: body.name as string } : entry);
      } else if (keys === 'order') {
        const order = body.order;
        if (!Array.isArray(order) || order.length !== list.length || new Set(order).size !== order.length ||
            !order.every(path => list.some(entry => entry.path === path))) {
          throw new HttpError(400, 'order 须恰好列出每个已登记的工作空间一次。');
        }
        next = order.map(path => list.find(entry => entry.path === path)!);
      } else throw new HttpError(400, '需要 {path, name} 或 {order}。');
      verify();
      save(next);
      return index();
    });
  }

  async function remove(url: URL, verify: () => void) {
    const paths = url.searchParams.getAll('path');
    if (paths.length !== 1 || [...url.searchParams.keys()].some(key => key !== 'path')) throw new HttpError(400, '需要一个 path。');
    return exclusive(async () => {
      const target = entryOf(paths[0]);
      const pfView = await view(true);
      if ('unavailable' in pfView) throw new HttpError(503, pfView.unavailable);
      const profiles = pfView.mappings.filter(row => row.path === target.path).map(row => row.profile);
      if (profiles.length) {
        // Clearing the projects of a Cell's only workspace is refused (bind), so the refusal says so up front.
        const only = profiles.filter(profile => pfView.mappings.filter(row => row.profile === profile).length === 1);
        throw new HttpError(409, only.length ? only.map(lastMapping).join('\n') : `AIHub ${profiles.join('、')} 仍映射此目录，请先清空其项目再移除。`, { profiles });
      }
      const unreadable = pfView.cells.filter(cell => cell.unreadable).map(cell => cell.profile);
      if (unreadable.length) {
        throw new HttpError(409, `无法读取 AIHub ${unreadable.join('、')} 的配置，暂不移除。`, { unreadable });
      }
      verify();
      save(registry().filter(entry => entry !== target));
      return { removed: true };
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
    const result = await run(['--profile', profile, '--json', 'projects', 'list']);
    if (result.kind === 'json' && Array.isArray(record(result.value)?.items)) {
      const items = record(result.value)!.items as unknown[];
      return { candidates: items.flatMap(raw => {
        const item = record(raw);
        if (!item || typeof item.name !== 'string' || !projectPattern.test(item.name) || item.status === 'deactivated') return [];
        const description = typeof item.description === 'string' && item.description ? item.description.slice(0, 512) : undefined;
        return [{ name: item.name, ...(description ? { description } : {}) }];
      }) };
    }
    // Transition: an AIHub without polyforge#290 answers a non-admin `projects list` with AUTH-403; the client then
    // falls back to typed names checked one by one with `projects get`. Delete this branch once the PUBLIC AIHub
    // runs a release carrying polyforge#288/#290: AUTH-403 then only means a revoked key (reason 'unavailable').
    if (result.kind === 'refused' && result.code === 'AUTH-403') return { candidates: null, reason: 'unsupported' };
    return { candidates: null, reason: 'unavailable' };
  }

  /** A pf refusal of a config write, as the route answers it: pf's own text, marked as pf's. */
  function refusedWrite(result: PfResult): HttpError {
    if (result.kind === 'missing') return new HttpError(503, pfMissing);
    if (result.kind === 'refused') return new HttpError(409, result.detail, { ...(result.code ? { code: result.code } : {}), source: 'pf' });
    return new HttpError(502, '返回结果无法识别。');
  }

  /**
   * Removes one `[memory_policy."<path>".<entry>]` table from a Cell's file: pf drops a table with its last list, and
   * each write is a CAS on the hash the previous one left. Answers the file's hash afterwards.
   */
  async function dropPolicy(profile: string, path: string, entry: string, expected: string): Promise<string> {
    let hash = expected;
    for (const list of ['record', 'skip']) {
      const written = await run(['--profile', profile, '--json', 'config', 'unset', `memory_policy.${entry}.${list}`,
        '--workspace', path, '--expect-hash', hash], root, editTimeoutMs);
      if (written.kind !== 'json') throw refusedWrite(written);
      const after = await readCell(profile);
      if (!after) throw new HttpError(503, `已移除 ${entry} 记忆策略的一部分，但随后无法读取该 AIHub 的配置；请刷新后重试。`);
      hash = after.hash;
      if (!after.declared(path).includes(entry)) return hash;
    }
    throw new HttpError(502, `未能移除 ${entry} 的记忆策略。`);
  }

  async function bind(body: Data, verify: () => void) {
    const { path, profile, projects, expectHash } = body;
    if (Object.keys(body).length !== 4 || typeof profile !== 'string' || !profilePattern.test(profile) ||
        typeof expectHash !== 'string' || !hashPattern.test(expectHash) || !Array.isArray(projects) || projects.length > 64 ||
        new Set(projects).size !== projects.length || !projects.every(name => typeof name === 'string' && projectPattern.test(name))) {
      throw new HttpError(400, '需要 path、profile、projects（不重复的项目名）与 expectHash。');
    }
    const names = projects as string[];
    return exclusive(async () => {
      const entry = entryOf(path);
      const pfView = await view(true);
      const cell = 'unavailable' in pfView ? undefined : pfView.cells.find(row => row.profile === profile);
      if (!writableCell(cell)) throw new HttpError(409, '该 AIHub 当前不可写。');
      if (cell?.unreadable) throw new HttpError(409, configUnreadable);
      // Every project must be readable through this Cell before anything is written.
      const checks: { name: string; ok: boolean }[] = [];
      for (const name of names) {
        const result = await run(['--profile', profile, '--json', 'projects', 'get', name]);
        if (result.kind === 'missing') throw new HttpError(503, pfMissing);
        if (result.kind === 'refused' && (result.code === 'DAEMON-410' || result.code === 'DAEMON-503')) throw new HttpError(503, result.detail);
        checks.push({ name, ok: result.kind === 'json' });
      }
      verify();
      if (checks.some(check => !check.ok)) throw new HttpError(422, '有项目无法通过该 AIHub 读取，未写入配置。', { projects: checks });
      // pf refuses a whole file that keeps a memory_policy table for a path or project it no longer maps, so the
      // tables the edit orphans go first: all of them when the mapping is cleared, else those of dropped projects.
      const config = await readCell(profile);
      if (!config) throw new HttpError(503, configUnreadable);
      const mapped = config.mappings.some(row => row.path === entry.path);
      // `cell` lets the client offer that Cell's settings.
      if (!names.length && mapped && config.mappings.length === 1) throw new HttpError(409, lastMapping(profile), { cell: profile });
      const orphaned = mapped ? config.declared(entry.path).filter(name => !names.length || (name !== 'default' && !names.includes(name))) : [];
      const unaddressable = orphaned.filter(name => name.includes('.'));
      if (unaddressable.length) {
        throw new HttpError(409, `项目名 ${unaddressable.join('、')} 含「.」，无法自动移除其记忆策略，请先手动删除。`);
      }
      verify();
      let hash = expectHash;
      try {
        for (const name of orphaned) hash = await dropPolicy(profile, entry.path, name, hash);
        const section = `[workspace."${entry.path}"]`;
        const written = await run(names.length
          ? ['--profile', profile, '--json', 'config', 'set', section, `projects=${names.join(',')}`, '--expect-hash', hash]
          : ['--profile', profile, '--json', 'config', 'unset', section, '--expect-hash', hash], root, editTimeoutMs);
        if (written.kind !== 'json') throw refusedWrite(written);
      } finally { invalidate(); }
      // A mapped workspace gets its default memory_policy block in this Cell's file.
      const result = names.length ? await init(entry.path, profile) : null;
      invalidate();
      const after = await view(true);
      verify();
      return { workspace: toWorkspace(after, entry), init: result };
    });
  }

  const handle: RouteHandler = async (req, res, url, { verify }) => {
    const matched = route.exec(url.pathname);
    if (!matched) return false;
    const sub = matched[1];
    const method = req.method;
    const noQuery = () => { if (url.search) throw new HttpError(400, '此接口不接受查询参数。'); };
    let result: Data;
    if (!sub && method === 'GET') { noQuery(); result = await index(); }
    else if (!sub && method === 'POST') { noQuery(); const body = await readJson(req, 64 * 1024); verify(); result = await add(body, verify); }
    else if (!sub && method === 'PATCH') { noQuery(); const body = await readJson(req, 320 * 1024); verify(); result = await patch(body, verify); }
    else if (!sub && method === 'DELETE') result = await remove(url, verify);
    else if (sub === 'folders' && method === 'GET') { noQuery(); result = await folders(); }
    else if (sub === 'init' && method === 'POST') { noQuery(); const body = await readJson(req, 16 * 1024); verify(); result = await initRoute(body, verify); }
    else if (sub === 'projects' && method === 'GET') result = await candidates(url);
    else if (sub === 'binding' && method === 'PUT') { noQuery(); const body = await readJson(req, 64 * 1024); verify(); result = await bind(body, verify); }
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

  return {
    handle,
    scope,
    /** Drops the cached pf view: the next read lists the Cells and their mappings again (after a Cell add or token change). */
    invalidate,
    /** The registered workspaces, or undefined while the registry file is damaged. */
    registered(): readonly { path: string; name: string }[] | undefined {
      return damaged ? undefined : entries;
    },
    /** The registered workspace containing cwd (or equal to it). */
    workspaceOf(cwd: string): string | undefined {
      return damaged ? undefined : matchWorkspace(entries, cwd);
    },
  };
}
