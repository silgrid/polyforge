import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ConfigConflict, dataDir, defaultConfigPath, readSmallFile, writeFileAtomic } from '@polyforge/settings';
import type { ConfigFile, ProjectSettings, WorkspaceSection } from '@polyforge/settings';
import { createClientState } from '@polyforge/settings/service';
import { matchWorkspace, object as record } from '@polyforge/contract';
import type { Binding, BindingConflict, BuiltinState, CellRef, DefaultHubIdentity, HubState, InitResult, Principal, Workspace, WorkspaceIndex } from '@polyforge/contract';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { defaultMemoryPolicy, PfRefusal, settled } from '@polyforge/contract/host';
import { mapLimited, profileName as profilePattern, projectName as projectPattern } from './data-scope.ts';
import { init } from './layout/workspace.ts';
import { workspaces } from './service/workspace-settings.ts';
import type { Pair, WorkspaceActivity, WorkspaceScope } from './workspace-index.ts';

type Data = Record<string, unknown>;
type Change = { body: Data; verify(): void };
type Projects = Record<string, ProjectSettings>;
type Entry = { path: string; name: string };
export interface WorkspaceSource {
  file: ConfigFile;
  reload(profile: string): Promise<void>;
  registry(fresh: boolean): Promise<{ profile: string; state: HubState }[] | undefined>;
  resolvePath(path: string): string;
  project(profile: string, project: string): Promise<unknown>;
  projects(profile: string): Promise<unknown>;
}

function problem(status: number, detail: string, extra?: Data) {
  return new PfError(`HTTP-${status}`, detail, extra && new GoRawJSON(JSON.stringify(extra)));
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && value.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(value) && value.trim().length > 0;
}

function validPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value) &&
    resolve(value) === value && value.isWellFormed() && !/["\\\x00-\x1f\x7f]/.test(value);
}

const writable = (cell?: CellRef) => cell?.state === 'serving' || cell?.state === 'degraded';
const builtinDown = new Set<BuiltinState>(['starting', 'stopped', 'failed', 'disabled']);
const nested = (a: string, b: string) => a !== b && !!(matchWorkspace([{ path: a }], b) || matchWorkspace([{ path: b }], a));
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

function workspace(path: string, section: WorkspaceSection): Workspace {
  return { path, name: section.name, bindings: bindings(section.project), ...(section.disabled && { disabled: true }) };
}

// The binding dialog can release projects in other directories. Its version covers those too;
// each changed section still needs its own CAS under the writer lock.
function bindingHash(hub: string, versions: string[]) {
  return createHash('sha256').update(JSON.stringify([hub, versions])).digest('hex');
}

function initialize(path: string, profile: string | null, memoryPolicy: 'unmapped' | 'inserted' | 'unchanged'): InitResult {
  try { return { ok: true, profile, notesFile: init(path).notes_path, memoryPolicy }; }
  catch (error) { return { ok: false, profile, error: (error as Error).message }; }
}

function seedPolicy(projects: Projects, profile: string | null) {
  let result: 'unmapped' | 'inserted' | 'unchanged' = 'unmapped';
  for (const project of Object.values(projects)) {
    if (profile !== null && project.hub !== profile) continue;
    if (result === 'unmapped') result = 'unchanged';
    if (!project.memory_policy) {
      project.memory_policy = defaultMemoryPolicy();
      result = 'inserted';
    }
  }
  return result;
}

// Only history grants read access to removed session directories. Never take those paths from UI state.
function sessionHistory(state: string) {
  const path = join(state, 'removed-session-roots.json');
  const file = readSmallFile(path, 512 * 1024);
  let roots: Entry[] = [];
  if (file.kind === 'file') {
    try {
      const rows = JSON.parse(file.bytes.toString());
      if (Array.isArray(rows)) roots = rows.filter(row => validPath(row?.path) && validName(row?.name));
    } catch { /* Unreadable history grants no access. */ }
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

export function createWorkspaces({ source, root, state, activity, builtin, installRoot, now = Date.now }: {
  source: WorkspaceSource; root: string; state: string; activity?: WorkspaceActivity; installRoot?: string;
  builtin?: () => Promise<{ identity?: DefaultHubIdentity; state: BuiltinState | 'unsupported' }>; now?: () => number;
}) {
  const { file, resolvePath } = source;
  const store = workspaces(file);
  const ui = createClientState(state);
  const history = sessionHistory(state);
  const protectedRoots = [state, ...installRoot === undefined ? [] : [installRoot], '/proc', '/sys', '/dev', join(root, 'Library'),
    dirname(defaultConfigPath()), dataDir(root)];
  const protectedPath = (path: string) => path === '/' || path === root || protectedRoots.some(dir => {
    const overlaps = (at: string) => at === path || nested(at, path);
    return overlaps(dir) || overlaps(resolvePath(dir));
  });
  let writing = false;
  let cached: { at: number; rows: ReturnType<WorkspaceSource['registry']> } | undefined;
  function invalidate() { cached = undefined; }

  function read<T>(fn: () => T): T {
    try { return fn(); }
    catch { throw problem(503, '无法读取 config.toml 中的工作空间配置。'); }
  }
  const sections = () => read(() => file.routing().workspace);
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
      if (profile === 'default' && local?.identity === 'builtin') cell.builtin = local.state === 'unsupported' ? 'unknown' : local.state;
      if (profile === 'default' && local?.identity === 'placeholder') cell.placeholder = true;
      list.cells.push(cell);
    }
    return list;
  }

  function canonicalDirectory(path: string): string {
    if (protectedPath(path)) throw problem(403, '不能登记或注销受保护的目录。');
    try {
      const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(realpathSync.native(path, { encoding: 'buffer' }));
      if (protectedPath(canonical)) throw problem(403, '不能登记或注销受保护的目录。');
      if (statSync(canonical).isDirectory()) return canonical;
    } catch (error) {
      if (error instanceof PfError) throw error;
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
    const name = basename(path);
    if (!validPath(path) || !validName(name)) throw problem(400, '真实路径或目录名不受支持。');
    const list = await index(true);
    if (list.workspaces.some(entry => {
      const existing = resolvePath(entry.path);
      return existing === path || nested(existing, path) || nested(entry.path, path);
    })) throw problem(409, '目录已登记或与已登记的工作空间互相嵌套。');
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

  async function reload(section: WorkspaceSection) {
    for (const { profile } of bindings(section.project)) await source.reload(profile);
  }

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
    const sessions = activity?.sessions(path) ?? 0;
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
    const project = target.value.project ?? {};
    const policy = seedPolicy(project, profile);
    const result = initialize(target.path, profile, policy);
    if (result.ok && policy === 'inserted') {
      await file.update({ workspace: target.path }, { project }, target);
      await reload(target.value);
    }
    return { init: result };
  }

  async function candidates(profile: string | null) {
    if (!profile || !profilePattern.test(profile)) throw problem(400, '需要一个有效的 AIHub 名。');
    const cell = profile === 'default' ? await builtin?.() : undefined;
    if (cell?.identity === 'builtin' && cell.state !== 'unsupported' && builtinDown.has(cell.state)) return { candidates: null, reason: 'stopped' };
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
    if (projects.length && cell?.builtin && builtinDown.has(cell.builtin)) throw problem(409, '内置 AIHub 未运行，启动后才能绑定它的项目。');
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
    verify();
    for (const result of results) {
      if (result instanceof PfRefusal && ['DAEMON-410', 'DAEMON-503'].includes(result.code)) throw problem(503, result.detail);
    }
    const checks = names.map((name, i) => ({ name, ok: !(results[i] instanceof PfRefusal) }));
    if (checks.some(check => !check.ok)) throw problem(422, '有项目无法通过该 AIHub 读取，未写入配置。', { projects: checks });
    const policy = seedPolicy(project, profile);
    if (bindingHash(read(() => file.read({ hub: profile })).cas, versions(sections())) !== expectHash) throw new ConfigConflict();
    let changed = false;
    try {
      for (const { from, project } of releases) {
        await file.update({ workspace: from.path }, { project }, from);
        changed = true;
      }
      await file.update({ workspace: path }, { project }, target);
      changed = true;
    } finally {
      if (changed) await source.reload(profile);
    }
    const result = names.length ? initialize(path, profile, policy) : null;
    const after = await index(true);
    verify();
    return { workspace: after.workspaces.find(row => row.path === path)!, init: result,
      configHash: after.cells.find(row => row.profile === profile)?.configHash ?? null };
  }

  const scope: WorkspaceScope = {
    async pairs(path?: string) {
      const all = sections();
      if (path !== undefined && !all[path]) throw problem(404, '未登记的工作空间。');
      return ordered(all).filter(entry => path === undefined || entry.path === path).flatMap(({ path }) =>
        bindings(all[path].project).flatMap(({ profile, projects }) => projects.map((project): Pair => ({ workspace: path, profile, project }))));
    },
  };

  function registered() {
    try { return ordered(sections()); } catch { return undefined; }
  }
  function containing(list: Entry[], dir: string) {
    return matchWorkspace(list, dir) ?? list.find(row => matchWorkspace([{ path: resolvePath(row.path) }], dir))?.path;
  }
  function workspaceOf(cwd: string) {
    return containing(registered() ?? [], resolvePath(cwd));
  }
  function removedWorkspace(cwd: string) {
    const list = registered();
    const dir = resolvePath(cwd);
    if (list && !containing(list, dir)) return history.find(dir);
  }
  return {
    list: (_p: Principal, _input: unknown, _signal: AbortSignal) => index(),
    projects: (_p: Principal, input: { profile: string | null }, _signal: AbortSignal) => candidates(input.profile),
    register: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => register(input)),
    deregister: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => deregister(input)),
    patch: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => patch(input)),
    init: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => initRoute(input)),
    bind: (_p: Principal, input: Change, _signal: AbortSignal) => exclusive(() => bind(input)),
    scope, invalidate, registered, workspaceOf, removedWorkspace, protectedPath,
    disabledAt(cwd: string) {
      const path = workspaceOf(cwd);
      return !!path && !!sections()[path]?.disabled;
    },
    deletedAt(cwd: string) { return removedWorkspace(cwd)?.name; },
  };
}
