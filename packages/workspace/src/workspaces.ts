import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { projectsGet, projectsList } from '@polyforge/pf-cli/verbs/admin';
import { initWorkspace } from '@polyforge/pf-cli/verbs/config';
import { dataDir, defaultConfigPath, resolvePath, moveAside, readSmallFile, writeFileAtomic } from '../../settings/src/index.ts';
import { matchWorkspace } from '../../contract/src/index.ts';
import type { Binding, BindingConflict, BuiltinState, CellRef, CellState, InitResult, Workspace, WorkspaceIndex } from '../../contract/src/index.ts';
import { cellRows, fileHash, readCellConfig, readRegistry, writeConfig } from '../../../apps/workstation/service/cells.ts';
import { contains } from '../../settings/src/config.ts';
import { mapLimited, profileName as profilePattern, projectName as projectPattern } from './data-scope.ts';
import type { DefaultCell } from '../../../apps/workstation/service/host-aihub.ts';
import { HttpError, json, readJson, record } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { jsonOf, pfHttpError, PfRefusal, settled, wireDoc } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import type { OpContext } from '@polyforge/pf-cli/kernel';
import type { ConfigWriteInput } from '@polyforge/pf-cli/verbs/config';
import type { Pair, RouteHandler, WorkspaceActivity, WorkspaceScope } from './workspace-index.ts';

// This service owns the registry; Cell/project mappings remain in pf and use its config lock and CAS.
const fileName = 'workspaces.json';
const maxWorkspaces = 64;
/** Deleted workspaces remembered for their sessions; the oldest go first. */
const maxDeleted = 256;
const maxFileBytes = 512 * 1024;
const cacheMs = 10_000;
/** The project checks of a binding that run at once: a share of the station pf's service-wide limit (pfConcurrency 8). */
const projectChecks = 4;
/** A config write or init waits for the running daemon's reload (pf's own client gives that 120 s), so allow more. */
const editTimeoutMs = 150_000;
const hashPattern = /^(?:[a-f0-9]{64}|absent)$/;
const route = /^\/api\/workspaces(?:\/(init|projects|binding|register|deregister))?$/;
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
 * `activity`: the station's sessions and terminals in a directory, which hold its deregistration. `builtin`: the
 * default Cell's identity and the built-in AIHub's state (host-aihub.ts), marked on the index's default Cell.
 * `installRoot`: a native host's install root, protected like the state directory; a source run has none.
 */
export function createWorkspaces({ pf, root, state, activity, builtin, installRoot, now = Date.now }: {
  pf: Pf; root: string; state: string; activity?: WorkspaceActivity; installRoot?: string;
  builtin?: () => Promise<DefaultCell>; now?: () => number;
}) {
  const file = join(state, fileName);
  const initial = load(file);
  let entries = initial.entries;
  let deleted = initial.deleted;
  let damaged = initial.damaged;
  let cached: { at: number; view: Promise<PfView> } | undefined;
  let writing = false;
  const protectedRoots = [state, ...installRoot === undefined ? [] : [installRoot], '/proc', '/sys', '/dev', join(root, 'Library'),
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
    if (!registry) return { unavailable: '无法读取 AIHub 列表（返回结果无法识别）' };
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
    // hostRoot stays null on the wire until the client stops reading it.
    const hostRoot = null;
    if ('unavailable' in pfView) {
      return { root, hostRoot, workspaces: list.map(entry => toWorkspace(pfView, entry)), unregistered: [], cells: [], unavailable: pfView.unavailable };
    }
    return {
      root, hostRoot, workspaces: list.map(entry => toWorkspace(pfView, entry)),
      unregistered: pfView.mappings.filter(row => !protectedPath(row.path) && !list.some(entry => entry.path === row.path)),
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

  /** The directory's real path, refused when it or its real path is protected. */
  function canonicalDirectory(path: string): string {
    const checkProtected = (candidate: string) => {
      if (protectedPath(candidate)) throw new HttpError(403, '不能登记或注销受保护的目录。');
    };
    checkProtected(path);
    try {
      const canonical = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(realpathSync.native(path, { encoding: 'buffer' }));
      checkProtected(canonical);
      if (statSync(canonical).isDirectory()) return canonical;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new HttpError(403, '主机无法访问该目录。');
      }
    }
    throw new HttpError(409, '目录不存在或无法确认。');
  }

  async function registerPath(path: string, verify: () => void) {
    return exclusive(async () => {
      const canonical = canonicalDirectory(path);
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
      if ('unavailable' in pfView || mappingBlockers(pfView).length) throw new HttpError(503, '无法确认 AIHub 已映射的目录。');
      for (const row of pfView.mappings) {
        const mapped = resolvePath(row.path);
        if (nested(mapped, canonical)) throw new HttpError(409, '工作空间不能与 AIHub 已映射的目录互相嵌套。');
        if (mapped === canonical && row.path !== canonical) throw new HttpError(409, '请先把 AIHub 映射改为真实路径。');
      }
      verify();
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

  /** Why the Cells' mappings are unknown: pf unreadable, or a Cell (a removed one aside) not serving or unreadable. */
  function mappingBlockers(pfView: PfView): string[] {
    if ('unavailable' in pfView) return [`${pfView.unavailable}，无法确认此目录的映射。`];
    return pfView.cells.flatMap(cell => cell.state === 'removed' ? [] : !writableCell(cell)
      ? [`AIHub ${cell.profile} 当前不可用（${cell.state}），无法确认它是否映射此目录。`]
      : cell.unreadable ? [`无法读取 AIHub ${cell.profile} 的配置，无法确认它是否映射此目录。`] : []);
  }

  function forget(entry: Entry): void {
    const tombstone = { path: entry.path, name: entry.name, deletedAt: new Date(now()).toISOString() };
    save(registry().filter(row => row.path !== entry.path), [...deleted.filter(row => row.path !== entry.path), tombstone].slice(-maxDeleted));
  }

  /** Deregistering keeps the folder and its mappings; only a running session or terminal in it holds it. */
  async function deregisterPath(path: string, verify: () => void) {
    return exclusive(async () => {
      if (protectedPath(path)) throw new HttpError(403, '不能登记或注销受保护的目录。');
      const entry = entryOf(path);
      verify();
      const blockers = activity?.busy(path) ?? [];
      if (blockers.length) throw new HttpError(409, blockers.join('\n'), { blockers });
      const sessions = activity?.sessions(path) ?? 0;
      forget(entry);
      return { deregistered: true, sessions };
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
      const result = names.length ? await init(entry.path, profile) : null;
      invalidate();
      const after = await view(true);
      verify();
      // The Cell's hash after the write: the next write of the same page carries it.
      const configHash = 'unavailable' in after ? null : after.cells.find(row => row.profile === profile)?.configHash ?? null;
      return { workspace: toWorkspace(after, entry), init: result, configHash };
    });
  }

  const handle: RouteHandler = async (req, res, url, { verify }) => {
    const matched = route.exec(url.pathname);
    if (!matched) return false;
    const sub = matched[1];
    const method = req.method;
    const noQuery = () => { if (url.search) throw new HttpError(400, '此接口不接受查询参数。'); };
    let result: Data;
    if ((sub === 'register' || sub === 'deregister') && method === 'POST') {
      // A host login only: no step or task token is one.
      noQuery();
      const body = await readJson(req, 16 * 1024);
      verify();
      if (Object.keys(body).length !== 1 || !validPath(body.path)) throw new HttpError(400, '需要绝对目录 path。');
      result = await (sub === 'register' ? registerPath : deregisterPath)(body.path, verify);
    } else if (!sub && method === 'GET') { noQuery(); result = await index(); }
    else if (!sub && method === 'PATCH') { noQuery(); const body = await readJson(req, 320 * 1024); verify(); result = await patch(body, verify); }
    else if (sub === 'init' && method === 'POST') { noQuery(); const body = await readJson(req, 16 * 1024); verify(); result = await initRoute(body, verify); }
    else if (sub === 'projects' && method === 'GET') result = await candidates(url);
    else if (sub === 'binding' && method === 'PUT') { noQuery(); const body = await readJson(req, 320 * 1024); verify(); result = await bind(body, verify); }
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
