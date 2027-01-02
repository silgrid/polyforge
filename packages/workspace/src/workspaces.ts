import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { access, lstat, mkdir, realpath, rename as renamePath, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ConfigConflict, dataDir, defaultConfigPath, readSmallFile, writeFileAtomic } from '@polyforge/settings';
import type { ConfigFile, ProjectBinding, WorkspaceSection } from '@polyforge/settings';
import { createClientState } from '@polyforge/settings/host';
import { matchWorkspace, object as record } from '@polyforge/contract';
import type { Binding, BindingConflict, CellRef, DefaultHubIdentity, HubState, InitResult, Principal, Workspace, WorkspaceBrowse, WorkspaceBrowseEntry, WorkspaceDirectoryVerdict, WorkspaceFolder, WorkspaceIndex, WorkspaceProtectedReason } from '@polyforge/contract';
import { failure as problem, PfError, readDirectoryEntries } from '@polyforge/kernel';
import { PfRefusal, settled } from '@polyforge/contract/host';
import { mapLimited, profileName as profilePattern, projectName as projectPattern } from './data-scope.ts';
import { init } from './layout/workspace.ts';
import { workspaces } from './service/workspace-settings.ts';
import { createProjectUnbinder, type DeleteRemoteResult } from './unbind.ts';
import type { Pair, WorkspaceActivity, WorkspaceScope } from './workspace-index.ts';

type Data = Record<string, unknown>;
type Change = { body: Data; verify(): void };
type Projects = Record<string, ProjectBinding>;
type Entry = { path: string; name: string };
export interface WorkspaceSource {
  file: ConfigFile;
  reload(profile: string): Promise<void>;
  check(profile: string, mapping: { workspace: string; projects: string[] }[]): Promise<unknown>;
  registry(fresh: boolean): Promise<{ profile: string; state: HubState }[] | undefined>;
  resolvePath(path: string): string;
  project(profile: string, project: string): Promise<unknown>;
  projects(profile: string): Promise<unknown>;
  deletedProjects?(profile: string): Promise<unknown>;
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && value.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(value) && value.trim().length > 0;
}

function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value) &&
    resolve(value) === value && value.isWellFormed() && !/["\\\x00-\x1f\x7f]/.test(value);
}

function validBrowsePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && value.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(value);
}

function validFolderName(value: unknown): value is string {
  return validName(value) && new TextEncoder().encode(value).length <= 255 &&
    !/[/"\\\p{Cc}]/u.test(value) && value !== '.' && value !== '..';
}

const folderNameProblem = '名称不能为空、不能含 /、"、\\ 或控制字符，不能是 . 或 ..，最多 64 个字符。';

const writable = (cell?: CellRef) => cell?.state === 'serving' || cell?.state === 'degraded';
const conflictText = ({ profile, project, path, name }: BindingConflict) => `项目 ${project} 已绑定到工作空间 ${name ?? path}（AIHub ${profile}）。`;

function bindings(projects: Projects = {}): Binding[] {
  const groups = new Map<string, string[]>();
  for (const [name, { hub }] of Object.entries(projects)) {
    const names = groups.get(hub) ?? [];
    names.push(name);
    groups.set(hub, names);
  }
  return Array.from(groups, ([profile, projects]) => ({ profile, projects }));
}

export function workspacePlaceId(path: string): string {
  return `workspace-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`;
}

function workspace(path: string, section: WorkspaceSection): Workspace {
  return { id: workspacePlaceId(path), path, name: section.name, bindings: bindings(section.project), ...(section.disabled && { disabled: true }) };
}

function bindingHash(hub: string, versions: string[]) {
  return createHash('sha256').update(JSON.stringify([hub, versions])).digest('hex');
}

function initialize(path: string, profile: string | null, memoryPolicy: 'unmapped' | 'unchanged'): InitResult {
  try { return { ok: true, profile, notesFile: init(path).notes_path, memoryPolicy }; }
  catch (error) { return { ok: false, profile, error: (error as Error).message }; }
}

function sessionHistory(state: string) {
  const path = join(state, 'removed-session-roots.json');
  const file = readSmallFile(path, 512 * 1024);
  let roots: Entry[] = [];
  if (file.kind === 'file') {
    try {
      const rows = JSON.parse(file.bytes.toString());
      if (Array.isArray(rows)) roots = rows.filter(row => validPath(row?.path) && validName(row?.name));
    } catch {}
  }
  return {
    remember(entry: Entry) {
      const next = [...roots.filter(row => row.path !== entry.path), entry].slice(-256);
      writeFileAtomic(path, JSON.stringify(next));
      roots = next;
    },
    find(cwd: string) {
      const path = matchWorkspace(roots, cwd);
      return roots.find(row => row.path === path);
    },
  };
}

export function createWorkspaces({ source, root, state, activity, builtin, installRoot, platform = process.platform, home = homedir(), now = Date.now }: {
  source: WorkspaceSource; root: string; state: string; activity?: WorkspaceActivity; installRoot?: string; platform?: NodeJS.Platform; home?: string;
  builtin?: () => Promise<{ identity?: DefaultHubIdentity }>; now?: () => number;
}) {
  const { file, resolvePath } = source;
  const store = workspaces(file);
  const ui = createClientState(state);
  const history = sessionHistory(state);
  const rootDir = resolvePath(root);
  const homeDir = resolvePath(home);
  type RootReason = Exclude<WorkspaceProtectedReason, 'root' | 'home' | 'mac-home'>;
  const protectedRoots: { path: string; reason: RootReason }[] = [
    { path: state, reason: 'host-state' },
    ...installRoot === undefined ? [] : [{ path: installRoot, reason: 'host-install' as const }],
    { path: '/proc', reason: 'system' }, { path: '/sys', reason: 'system' }, { path: '/dev', reason: 'system' },
    { path: join(root, 'Library'), reason: 'library' },
    { path: dirname(defaultConfigPath()), reason: 'pf-config' },
    { path: dataDir(root), reason: 'pf-config' },
  ];
  type RootHit = { root: string; index: number; reason: RootReason };
  type VerdictContext = { roots: RootHit[]; registered: { path: string; name: string }[] };
  const rootPaths = (entry: { path: string }) => [...new Set([entry.path, resolvePath(entry.path)])].map(path => path === '/' ? '/' : path.replace(/\/+$/, ''));
  const rootHits = (): RootHit[] => protectedRoots.flatMap((entry, index) => rootPaths(entry).map(root => ({ root, index, reason: entry.reason })));
  function protectedReasonAt(at: string, roots: RootHit[]): WorkspaceProtectedReason | undefined {
    if (at === '/') return 'root';
    if (at === root || at === rootDir || at === homeDir) return 'home';
    const hits: (RootHit & { relation: 'exact' | 'ancestor' | 'descendant' })[] = [];
    for (const entry of roots) {
      const dir = entry.root;
      const relation = at === dir ? 'exact' : at.startsWith(dir === '/' ? '/' : `${dir}/`) ? 'ancestor' : dir.startsWith(at === '/' ? '/' : `${at}/`) ? 'descendant' : undefined;
      if (relation) hits.push({ ...entry, relation });
    }
    if (!hits.length) {
      return platform === 'darwin' && at !== homeDir && !at.startsWith(homeDir === '/' ? '/' : `${homeDir}/`) ? 'mac-home' : undefined;
    }
    const exact = hits.filter(hit => hit.relation === 'exact').sort((a, b) => a.index - b.index)[0];
    if (exact) return exact.reason;
    const containing = hits.filter(hit => hit.relation === 'ancestor');
    if (containing.length) return containing.sort((a, b) => b.root.length - a.root.length || a.index - b.index)[0]!.reason;
    return hits.sort((a, b) => a.root.length - b.root.length || a.index - b.index)[0]!.reason;
  }
  function protectedReason(path: string): WorkspaceProtectedReason | undefined {
    return protectedReasonAt(resolvePath(path), rootHits());
  }
  const protectedPath = (path: string) => protectedReason(path) !== undefined;
  function blockedInsideProtectedAt(at: string, roots: RootHit[]) {
    if (at === '/') return false;
    return roots.some(({ root }) => root !== '/' && at !== root && at.startsWith(`${root}/`));
  }
  function blockedInsideProtected(path: string) {
    return blockedInsideProtectedAt(resolvePath(path), rootHits());
  }
  let writing = false;
  let cached: { at: number; rows: ReturnType<WorkspaceSource['registry']> } | undefined;
  function invalidate() { cached = undefined; }

  function read<T>(fn: () => T): T {
    try { return fn(); }
    catch { throw problem(503, '无法读取 config.toml 中的工作空间配置。'); }
  }
  const sections = () => read(() => file.routing().workspace);

  function verdictContext(all: Record<string, WorkspaceSection>): VerdictContext {
    return { roots: rootHits(), registered: Object.entries(all).map(([workspacePath, section]) => ({ path: resolvePath(workspacePath), name: section.name })) };
  }
  function verdictAt(at: string, { roots, registered }: VerdictContext): WorkspaceDirectoryVerdict {
    const reason = protectedReasonAt(at, roots);
    if (reason) return { state: 'protected', reason };
    if (!validPath(at) || !validName(basename(at))) return { state: 'protected', reason: 'name-invalid' };
    for (const row of registered) if (row.path === at) return { state: 'registered', workspace: { path: row.path, name: row.name } };
    const inside = registered.filter(row => at !== row.path && at.startsWith(row.path === '/' ? '/' : `${row.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (inside) return { state: 'inside-registered', workspace: { path: inside.path, name: inside.name } };
    const contains = registered.filter(row => row.path !== at && row.path.startsWith(at === '/' ? '/' : `${at}/`))
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (contains.length) return { state: 'contains-registered', workspaces: contains.map(row => ({ path: row.path, name: row.name })) };
    return { state: 'ok' };
  }
  function verdict(path: string, all: Record<string, WorkspaceSection>): WorkspaceDirectoryVerdict {
    return verdictAt(resolvePath(path), verdictContext(all));
  }

  function snapshot(path: unknown) {
    if (typeof path === 'string') {
      const { value, cas } = read(() => store.read(path));
      if (value) return { path, value, cas };
    }
    throw problem(404, '未登记的工作空间。');
  }

  function versions(all: Record<string, WorkspaceSection>) {
    return read(() => Object.keys(all).map(path => store.read(path).cas));
  }

  function ordered(all: Record<string, WorkspaceSection>): Entry[] {
    const order = record(ui.read().state)?.workspaceOrder;
    const paths = Object.keys(all);
    if (Array.isArray(order)) {
      const rank = (path: string) => order.includes(path) ? order.indexOf(path) : order.length;
      paths.sort((a, b) => rank(a) - rank(b));
    }
    return paths.map(path => ({ path, name: all[path].name }));
  }

  async function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (writing) throw problem(409, '已有一项工作空间操作正在进行。');
    writing = true;
    try { return await operation(); }
    catch (error) {
      if (error instanceof ConfigConflict) throw problem(409, error.message);
      if (error instanceof PfError) throw error;
      if (error instanceof PfRefusal) throw problem(503, error.reason());
      if ((error as NodeJS.ErrnoException).code) throw problem(503, '无法保存工作空间配置。');
      throw error;
    } finally { writing = false; }
  }

  async function index(fresh = false): Promise<WorkspaceIndex> {
    if (fresh || !cached || now() - cached.at >= 10_000) cached = { at: now(), rows: source.registry(fresh) };
    const [rows, local] = await Promise.all([settled(cached.rows), builtin?.()]);
    const all = sections();
    const list: WorkspaceIndex = { root, hostRoot: null, workspaces: ordered(all).map(({ path }) => workspace(path, all[path])), unregistered: [], cells: [] };
    if (!rows || rows instanceof PfRefusal) {
      list.unavailable = `无法读取 AIHub 列表（${rows ? rows.reason() : '返回结果无法识别'}）`;
      return list;
    }
    const revisions = versions(all);
    for (const { profile, state } of rows) {
      const cell: CellRef = { profile, state, configHash: null };
      if (writable(cell)) {
        const hub = read(() => file.read({ hub: profile }));
        if (hub.value) cell.configHash = bindingHash(hub.cas, revisions);
        else cell.unreadable = true;
      }
      if (profile === 'default' && local?.identity === 'builtin') cell.builtin = 'unknown';
      if (profile === 'default' && local?.identity === 'placeholder') cell.placeholder = true;
      list.cells.push(cell);
    }
    return list;
  }

  function canonicalDirectory(path: string): string {
    try {
      const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(realpathSync.native(path, { encoding: 'buffer' }));
      if (statSync(canonical).isDirectory()) return canonical;
    } catch (error) {
      if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw problem(403, '主机无法访问该目录。');
    }
    throw problem(409, '目录不存在或无法确认。');
  }

  function directory({ body }: Change) {
    if (Object.keys(body).length !== 1 || !validPath(body.path)) throw problem(400, '需要绝对目录 path。');
    return body.path;
  }

  async function register(input: Change) {
    const path = canonicalDirectory(directory(input));
    const decision = verdict(path, sections());
    if (decision.state === 'protected') {
      if (decision.reason === 'name-invalid') throw problem(400, '真实路径或目录名不受支持。');
      throw problem(403, '不能登记或注销受保护的目录。');
    }
    if (decision.state !== 'ok') throw problem(409, '目录已登记或与已登记的工作空间互相嵌套。');
    const name = basename(path);
    if (!validPath(path) || !validName(name)) throw problem(400, '真实路径或目录名不受支持。');
    const list = await index(true);
    if (list.workspaces.length >= 64) throw problem(409, '最多登记 64 个工作空间。');
    if (list.unavailable || list.cells.some(cell => cell.state !== 'removed' && (!writable(cell) || (cell.unreadable && !cell.placeholder)))) {
      throw problem(503, '无法确认 AIHub 已映射的目录。');
    }
    input.verify();
    try { accessSync(path, constants.W_OK | constants.X_OK); }
    catch { throw problem(403, '主机对该文件夹没有写权限。'); }
    await store.add(path, name);
    const result = initialize(path, null, 'unmapped');
    return { workspace: workspace(path, { name }), ...(!result.ok && { init: result }) };
  }

  function ioProblem(error: unknown): never {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EACCES' || code === 'EPERM') throw problem(403, '主机无法访问该目录。');
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw problem(404, '目录不存在或无法确认。');
    if (code) throw problem(500, '主机无法读取该目录。');
    throw error;
  }

  async function resolveDirectory(path: string) {
    const dir = await realpath(path).catch(error => ioProblem(error));
    const info = await stat(dir).catch(error => ioProblem(error));
    if (!info.isDirectory()) throw problem(409, '路径不是目录。');
    return dir;
  }

  async function accessibleDirectory(path: string): Promise<string | undefined> {
    try {
      const dir = await realpath(path);
      if (!(await stat(dir)).isDirectory()) return undefined;
      await access(dir, constants.R_OK | constants.X_OK);
      return dir;
    } catch { return undefined; }
  }

  async function browse(_p: Principal, input: { path?: string; hidden?: boolean }, _signal: AbortSignal): Promise<WorkspaceBrowse> {
    const hidden = input.hidden === true;
    if (input.path !== undefined && input.path !== '' && !validBrowsePath(input.path)) throw problem(400, '查询参数无效。');
    const all = sections();
    const context = verdictContext(all);
    let requested = input.path;
    if (requested === undefined || requested === '') {
      const last = Object.keys(all).at(-1);
      const candidate = last === undefined ? undefined : await accessibleDirectory(dirname(last));
      requested = candidate ?? await accessibleDirectory(homeDir);
      if (requested === undefined) throw problem(403, '主机无法访问该目录。');
    }
    const dir = await resolveDirectory(requested);
    if (blockedInsideProtectedAt(dir, context.roots)) throw problem(403, '不能进入受保护的目录内部。');
    await access(dir, constants.R_OK | constants.X_OK).catch(error => ioProblem(error));
    const listing = await readDirectoryEntries(dir).catch(error => ioProblem(error));
    const entries: WorkspaceBrowseEntry[] = [];
    let truncated = false;
    for (const item of listing.entries) {
      if (!hidden && item.name.startsWith('.')) continue;
      let path: string | undefined;
      if (item.isDirectory) path = join(dir, item.name);
      else if (item.isSymbolicLink) {
        try {
          const child = join(dir, item.name);
          if ((await stat(child)).isDirectory()) path = await realpath(child);
        } catch { continue; }
      }
      if (path === undefined) continue;
      if (entries.length === 1000) { truncated = true; break; }
      entries.push({ ...verdictAt(path, context), name: item.name, path, enterable: !blockedInsideProtectedAt(path, context.roots),
        ...(item.isSymbolicLink && { link: true }) });
    }
    return { ...verdictAt(dir, context), path: dir, home: homeDir, parent: dir === '/' ? null : dirname(dir), hidden, truncated, entries };
  }

  async function createFolder(_p: Principal, input: { parent: unknown; name: unknown; hidden?: unknown }, _signal: AbortSignal): Promise<WorkspaceFolder> {
    if (Object.keys(input).some(key => key !== 'parent' && key !== 'name' && key !== 'hidden')) {
      throw problem(400, '需要 parent、name 与可选的 hidden。');
    }
    if (input.hidden !== undefined && typeof input.hidden !== 'boolean') throw problem(400, 'hidden 须为 true 或 false。');
    if (!validBrowsePath(input.parent)) throw problem(400, '需要绝对目录 parent。');
    if (!validFolderName(input.name)) throw problem(400, folderNameProblem);
    if (input.name.startsWith('.') && input.hidden !== true) throw problem(400, '名称不能以 . 开头，除非显示隐藏目录。');
    const all = sections();
    const parent = await realpath(input.parent).catch(error => ioProblem(error));
    const info = await stat(parent).catch(error => ioProblem(error));
    if (!info.isDirectory()) throw problem(409, '路径不是目录。');
    await access(parent, constants.R_OK | constants.X_OK).catch(error => ioProblem(error));
    if (blockedInsideProtected(parent)) throw problem(403, '不能进入受保护的目录内部。');
    const target = join(parent, input.name);
    const decision = verdict(target, all);
    if (decision.state === 'protected') {
      if (decision.reason === 'mac-home') throw problem(403, 'Mac 上只能选家目录下的文件夹。');
      throw problem(403, '不能在这个位置新建文件夹：这是受保护的目录。');
    }
    if (decision.state === 'inside-registered') throw problem(409, '不能在已登记的工作空间内新建文件夹。');
    if (decision.state === 'registered') throw problem(409, '这个目录已经登记为工作空间。');
    if (decision.state === 'contains-registered') throw problem(409, '这个目录包含已登记的工作空间，不能用作新文件夹。');
    try {
      await mkdir(target);
      return { path: target, state: 'ok' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST') {
        const stats = await lstat(target).catch(lstatError => ioProblem(lstatError));
        if (stats.isDirectory()) return { path: target, ...verdict(target, sections()) };
        throw problem(409, '已有同名的文件或符号链接。');
      }
      if (code === 'EACCES' || code === 'EPERM') throw problem(403, '主机没有在这个目录下新建文件夹的权限。');
      if (code === 'ENOENT' || code === 'ENOTDIR') throw problem(404, '目录不存在或无法确认。');
      if (code) throw problem(500, '主机无法新建文件夹。');
      throw error;
    }
  }

  function folderGuard(source: string, all: Record<string, WorkspaceSection>, action: 'rename' | 'delete') {
    const decision = verdict(source, all);
    if (decision.state === 'protected') {
      if (decision.reason === 'mac-home') throw problem(403, 'Mac 上只能选家目录下的文件夹。');
      throw problem(403, action === 'rename' ? '不能重命名受保护的目录。' : '不能删除受保护的目录。');
    }
    if (decision.state === 'registered') {
      throw problem(409, action === 'rename' ? '已登记的工作空间不能重命名。' : '已登记的工作空间不能删除。');
    }
    if (decision.state === 'inside-registered') {
      throw problem(409, action === 'rename' ? '不能在已登记的工作空间内重命名文件夹。' : '不能在已登记的工作空间内删除文件夹。');
    }
    if (decision.state === 'contains-registered') {
      throw problem(409, action === 'rename' ? '目录包含已登记的工作空间，不能重命名。' : '目录包含已登记的工作空间，不能删除。');
    }
  }

  async function sourceDirectory(path: string, action: 'rename' | 'delete') {
    const before = await lstat(path).catch(error => ioProblem(error));
    if (before.isSymbolicLink()) throw problem(409, action === 'rename' ? '不能重命名符号链接。' : '不能删除符号链接。');
    if (!before.isDirectory()) throw problem(409, '路径不是目录。');
    return realpath(path).catch(error => ioProblem(error));
  }

  async function renameFolder(input: { path: unknown; name: unknown; hidden?: unknown }): Promise<WorkspaceFolder> {
    if (Object.keys(input).some(key => key !== 'path' && key !== 'name' && key !== 'hidden')) {
      throw problem(400, '需要 path、name 与可选的 hidden。');
    }
    if (input.hidden !== undefined && typeof input.hidden !== 'boolean') throw problem(400, 'hidden 须为 true 或 false。');
    if (!validBrowsePath(input.path)) throw problem(400, '需要绝对目录 path。');
    if (!validFolderName(input.name)) throw problem(400, folderNameProblem);
    if (input.name.startsWith('.') && input.hidden !== true) throw problem(400, '名称不能以 . 开头，除非显示隐藏目录。');
    const all = sections();
    const source = await sourceDirectory(input.path, 'rename');
    folderGuard(source, all, 'rename');
    const target = join(dirname(source), input.name);
    const targetDecision = verdict(target, all);
    if (targetDecision.state === 'protected') {
      if (targetDecision.reason === 'mac-home') throw problem(403, 'Mac 上只能选家目录下的文件夹。');
      throw problem(403, '不能重命名到这个位置：这是受保护的目录。');
    }
    if (targetDecision.state === 'registered') throw problem(409, '目标目录已经登记为工作空间。');
    if (targetDecision.state === 'inside-registered') throw problem(409, '不能在已登记的工作空间内重命名文件夹。');
    if (targetDecision.state === 'contains-registered') throw problem(409, '目标目录包含已登记的工作空间，不能重命名。');
    const sourceStat = await lstat(source).catch(error => ioProblem(error));
    const exists = await lstat(target).then(info => info.dev !== sourceStat.dev || info.ino !== sourceStat.ino, error => {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      if (code === 'EACCES' || code === 'EPERM') throw problem(403, '主机没有访问目标位置的权限。');
      if (code) throw problem(500, '主机无法检查目标位置。');
      throw error;
    });
    if (exists) throw problem(409, '已有同名文件夹。');
    try { await renamePath(source, target); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST' || code === 'ENOTEMPTY') throw problem(409, '已有同名文件夹。');
      if (code === 'ENOENT' || code === 'ENOTDIR') throw problem(404, '目录不存在或无法确认。');
      if (code === 'EACCES' || code === 'EPERM') throw problem(403, '主机没有重命名该目录的权限。');
      if (code === 'EBUSY') throw problem(409, '目录正在使用中。');
      if (code === 'ENAMETOOLONG' || code === 'EINVAL') throw problem(400, folderNameProblem);
      if (code) throw problem(500, '主机无法重命名该目录。');
      throw error;
    }
    return { path: target, ...verdict(target, sections()) };
  }

  async function deleteFolder(input: { path: unknown }): Promise<{ deleted: true; path: string }> {
    if (Object.keys(input).length !== 1 || !validBrowsePath(input.path)) throw problem(400, '需要绝对目录 path。');
    const all = sections();
    const source = await sourceDirectory(input.path, 'delete');
    folderGuard(source, all, 'delete');
    try { await rmdir(source); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOTEMPTY' || code === 'EEXIST') throw problem(409, '目录不为空。');
      if (code === 'ENOENT' || code === 'ENOTDIR') throw problem(404, '目录不存在或无法确认。');
      if (code === 'EACCES' || code === 'EPERM') throw problem(403, '主机没有删除该目录的权限。');
      if (code === 'EBUSY') throw problem(409, '目录正在使用中。');
      if (code) throw problem(500, '主机无法删除该目录。');
      throw error;
    }
    return { deleted: true, path: source };
  }

  async function reload(section: WorkspaceSection) {
    for (const { profile } of bindings(section.project)) await source.reload(profile);
  }

  async function permitted(profiles: string[], changed: Record<string, WorkspaceSection | undefined>) {
    const after = Object.entries({ ...sections(), ...changed }).flatMap(([workspace, section]) =>
      !section || section.disabled ? [] : bindings(section.project).map(binding => ({ workspace, ...binding })));
    for (const profile of profiles) {
      const mapping = after.filter(row => row.profile === profile).map(({ workspace, projects }) => ({ workspace, projects }));
      const refusal = await settled(source.check(profile, mapping));
      if (refusal instanceof PfRefusal && refusal.code === 'DAEMON-409') throw problem(409, refusal.detail);
    }
  }
  const profilesOf = (section: WorkspaceSection) => bindings(section.project).map(({ profile }) => profile);
  const unbinder = createProjectUnbinder({ file, state, reload: source.reload, invalidate, permitted,
    resolveProject: source.project, deletedProjects: source.deletedProjects });

  async function patch({ body, verify }: Change) {
    const keys = Object.keys(body).sort().join(',');
    if (keys === 'order') {
      const { order } = body;
      const paths = Object.keys(sections());
      if (!Array.isArray(order) || order.length !== paths.length || new Set(order).size !== order.length || !order.every(p => paths.includes(p))) {
        throw problem(400, 'order 须恰好列出每个已登记的工作空间一次。');
      }
      verify();
      ui.write({ workspaceOrder: order });
    } else if (keys === 'name,path') {
      if (!validName(body.name)) throw problem(400, '名称须为 1–64 个字符且不含控制字符。');
      const target = snapshot(body.path);
      verify();
      await store.rename(target.path, body.name, target);
    } else if (keys === 'disabled,path') {
      if (typeof body.disabled !== 'boolean') throw problem(400, 'disabled 须为 true 或 false。');
      const target = snapshot(body.path);
      if (body.disabled) await permitted(profilesOf(target.value), { [target.path]: { ...target.value, disabled: true } });
      verify();
      await store.setDisabled(target.path, body.disabled, target);
      await reload(target.value);
    } else throw problem(400, '需要 {path, name}、{path, disabled} 或 {order}。');
    return index();
  }

  async function deregister(input: Change) {
    const path = directory(input);
    if (protectedPath(path)) throw problem(403, '不能登记或注销受保护的目录。');
    const target = snapshot(path);
    input.verify();
    const blockers = activity?.busy(path) ?? [];
    if (blockers.length) throw problem(409, blockers.join('\n'), { blockers });
    await permitted(profilesOf(target.value), { [path]: undefined });
    const sessions = activity?.sessions(path) ?? 0;
    await activity?.stop(path);
    history.remember({ path, name: target.value.name });
    await store.remove(path, target);
    await reload(target.value);
    return { deregistered: true, sessions };
  }

  async function initRoute({ body, verify }: Change) {
    const { profile } = body;
    if (Object.keys(body).length !== 2 || (profile !== null && (typeof profile !== 'string' || !profilePattern.test(profile)))) {
      throw problem(400, '需要 path 与 profile（AIHub 名或 null）。');
    }
    const target = snapshot(body.path);
    if (profile !== null && !writable((await index(true)).cells.find(cell => cell.profile === profile))) throw problem(409, '该 AIHub 当前不可写。');
    verify();
    const result = initialize(target.path, profile, profile === null ? 'unmapped' : 'unchanged');
    return { init: result };
  }

  async function candidates(profile: string | null) {
    if (!profile || !profilePattern.test(profile)) throw problem(400, '需要一个有效的 AIHub 名。');
    const result = await settled(source.projects(profile));
    const items = result instanceof PfRefusal ? undefined : record(result)?.items;
    if (!Array.isArray(items)) return { candidates: null, reason: 'unavailable' };
    return { candidates: items.flatMap(raw => {
      const item = record(raw);
      if (!item || typeof item.name !== 'string' || !projectPattern.test(item.name) || item.status === 'deactivated') return [];
      const description = typeof item.description === 'string' && item.description ? item.description.slice(0, 512) : undefined;
      return [{ name: item.name, ...(description ? { description } : {}) }];
    }) };
  }

  async function bind({ body, verify }: Change) {
    const { profile, projects, expectHash, release = [] } = body;
    const keys = Object.keys(body).sort().join(',');
    if ((keys !== 'expectHash,path,profile,projects' && keys !== 'expectHash,path,profile,projects,release') ||
        typeof profile !== 'string' || !profilePattern.test(profile) ||
        typeof expectHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectHash) || !Array.isArray(projects) || projects.length > 64 ||
        new Set(projects).size !== projects.length || !projects.every(name => typeof name === 'string' && projectPattern.test(name)) ||
        !Array.isArray(release) || ('release' in body && !release.length) || release.length > 64 || !release.every(validPath)) {
      throw problem(400, '需要 path、profile、projects（不重复的项目名）与 expectHash，以及可选的 release（目录列表）。');
    }
    const target = snapshot(body.path);
    const { path } = target;
    const view = await index(true);
    const cell = view.cells.find(row => row.profile === profile);
    if (!writable(cell)) throw problem(409, '该 AIHub 当前不可写。');
    if (projects.length && cell?.placeholder) throw problem(409, '此主机没有默认 AIHub，不能绑定它的项目。');
    if (cell?.configHash !== expectHash) throw new ConfigConflict();
    const names: string[] = projects;
    const conflicts: BindingConflict[] = [];
    const releases = [];
    for (const row of view.workspaces) {
      const binding = row.bindings.find(b => b.profile === profile);
      if (!binding || row.path === path) continue;
      const taken = binding.projects.filter(name => names.includes(name));
      if (!taken.length) continue;
      if (!release.includes(row.path)) {
        for (const project of taken) conflicts.push({ profile, project, path: row.path, name: row.name });
      } else {
        const from = snapshot(row.path);
        const project = { ...from.value.project };
        for (const name of taken) delete project[name];
        releases.push({ from, project });
      }
    }
    if (conflicts.length) throw problem(409, conflicts.map(conflictText).join('\n'), { conflicts });
    const project = { ...target.value.project };
    for (const [name, p] of Object.entries(project)) if (p.hub === profile && !names.includes(name)) delete project[name];
    for (const name of names) {
      if (!Object.hasOwn(project, name)) project[name] = { hub: profile };
      else if (project[name].hub !== profile) throw problem(409, `项目 ${name} 已绑定到 AIHub ${project[name].hub}。`);
    }
    const results = await mapLimited(names, 4, name => settled(source.project(profile, name)));
    for (const result of results) {
      if (result instanceof PfRefusal && ['DAEMON-410', 'DAEMON-503'].includes(result.code)) throw problem(503, result.detail);
    }
    const checks = names.map((name, i) => ({ name, ok: !(results[i] instanceof PfRefusal) }));
    if (checks.some(check => !check.ok)) throw problem(422, '有项目无法通过该 AIHub 读取，未写入配置。', { projects: checks });
    await permitted([profile], { [path]: { ...target.value, project },
      ...Object.fromEntries(releases.map(({ from, project }) => [from.path, { ...from.value, project }])) });
    verify();
    if (bindingHash(read(() => file.read({ hub: profile })).cas, versions(sections())) !== expectHash) throw new ConfigConflict();
    let changed: string[] | undefined;
    try {
      for (const { from, project } of releases) {
        await file.update({ workspace: from.path }, { project }, from);
        changed = [];
      }
      await file.update({ workspace: path }, { project }, target);
      changed = names;
    } finally {
      if (changed) await unbinder.afterBind(profile, changed);
    }
    const result = names.length ? initialize(path, profile, 'unchanged') : null;
    const after = await index(true);
    verify();
    return { workspace: after.workspaces.find(row => row.path === path)!, init: result,
      configHash: after.cells.find(row => row.profile === profile)?.configHash ?? null };
  }

  function pairs(path?: string): Pair[] {
    const all = sections();
    if (path !== undefined && !all[path]) throw problem(404, '未登记的工作空间。');
    return ordered(all).filter(entry => path === undefined || entry.path === path).flatMap(({ path }) =>
      bindings(all[path].project).flatMap(({ profile, projects }) => projects.map((project): Pair => ({ workspace: path, profile, project }))));
  }
  const scope: WorkspaceScope = { pairs: async path => pairs(path) };

  function registered() {
    try { return ordered(sections()); } catch { return undefined; }
  }
  const containing = (list: Entry[], dir: string) =>
    matchWorkspace(list, dir) ?? list.find(row => matchWorkspace([{ path: resolvePath(row.path) }], dir))?.path;
  const workspaceOf = (cwd: string) => containing(registered() ?? [], resolvePath(cwd));
  function removedWorkspace(cwd: string) {
    const list = registered();
    const dir = resolvePath(cwd);
    if (list && !containing(list, dir)) return history.find(dir);
  }
  async function listWorkspaces() {
    if (!writing && unbinder.hasPending()) await exclusive(() => unbinder.reconcile()).catch(() => {});
    return index();
  }
  function disabledAt(cwd: string) {
    const path = workspaceOf(cwd);
    return !!path && !!sections()[path]?.disabled;
  }
  return {
    list: (_p: Principal, _input: unknown, _signal: AbortSignal) => listWorkspaces(),
    projects: (_p: Principal, input: { profile: string | null }, _signal: AbortSignal) => candidates(input.profile),
    browse, createFolder, protectedReason, blockedInsideProtected,
    renameFolder: (_p: Principal, input: { path: unknown; name: unknown; hidden?: unknown }, _signal: AbortSignal) =>
      exclusive(() => renameFolder(input)),
    deleteFolder: (_p: Principal, input: { path: unknown }, _signal: AbortSignal) => exclusive(() => deleteFolder(input)),
    verdict: (path: string, all: Record<string, WorkspaceSection> = sections()) => verdict(path, all),
    register: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => register(input)),
    deregister: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => deregister(input)),
    patch: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => patch(input)),
    init: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => initRoute(input)),
    bind: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => bind(input)),
    unbindProject: (profile: string, project: string) => exclusive(() => unbinder.unbindProject(profile, project)),
    deleteProject: <T>(profile: string, project: string, remote: () => Promise<DeleteRemoteResult<T>>, beforeRemote?: () => void) =>
      exclusive(() => unbinder.deleteProject(profile, project, remote, beforeRemote)),
    scope, pairs, invalidate, registered, workspaceOf, removedWorkspace, protectedPath, disabledAt,
    deletedAt: (cwd: string) => removedWorkspace(cwd)?.name,
  };
}
