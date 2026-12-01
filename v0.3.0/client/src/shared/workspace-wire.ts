// Reads the workstation's workspace replies (/api/workspaces…, wave2 plan §2) into the
// shapes of ./workspaces.ts and ./contract.ts. Anything that does not match is refused
// whole: the shell then shows a read error instead of a partial workspace list.
import type { BindingResult, ProjectCandidates, WorkspaceAdded, WorkspaceRemoval } from './contract.ts';
import { validProfile } from './jobs-wire.ts';
import { record } from './wire.ts';
import type { Binding, BindingError, CellRef, InitResult, Workspace, WorkspaceFolder, WorkspaceFolders, WorkspaceIndex } from './workspaces.ts';

const invalid = () => new Error('主机返回了无效的工作空间数据。');
const text = (value: unknown, max = 2000) => typeof value === 'string' ? value.slice(0, max) : '';

export const validWorkspacePath = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');
/** An AIHub project name as a Cell maps it (`[workspace."<path>"] projects=a,b`). */
export const validProjectName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
const validName = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 64 && !/\p{Cc}/u.test(value);
/**
 * A first-level folder name the workstation takes (workspaces.ts validFolder and validPath): 1–64 characters, not
 * blank, no slash, backslash, quote or control character, no leading `.`.
 */
export const validFolderName = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 64 && value.isWellFormed() && Boolean(value.trim()) &&
  !/["/\\\x00-\x1f\x7f]/.test(value) && !value.startsWith('.');
const cellStates = new Set<unknown>(['serving', 'degraded', 'invalid', 'removed', 'pending']);

function list<T>(value: unknown, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(read);
}

function binding(value: unknown): Binding {
  const { profile, projects } = record(value);
  if (!validProfile(profile)) throw invalid();
  return { profile, projects: list(projects, name => { if (!validProjectName(name)) throw invalid(); return name; }) };
}

export function workspace(value: unknown): Workspace {
  const { path, name, bindings } = record(value);
  if (!validWorkspacePath(path) || !validName(name)) throw invalid();
  return { path, name, bindings: list(bindings, binding) };
}

function cell(value: unknown): CellRef {
  const { profile, state, configHash, unreadable } = record(value);
  if (!validProfile(profile) || !cellStates.has(state) || (configHash !== null && typeof configHash !== 'string') ||
      (unreadable !== undefined && typeof unreadable !== 'boolean')) throw invalid();
  return { profile, state: state as CellRef['state'], configHash, ...(unreadable ? { unreadable } : {}) };
}

export function workspaceIndex(value: unknown): WorkspaceIndex {
  const row = record(value);
  // hostRoot is a path on the machine that runs the workstation: shown, never opened.
  if (!validWorkspacePath(row.root) || (row.hostRoot !== null && (!validWorkspacePath(row.hostRoot) || /\p{Cc}/u.test(row.hostRoot)))) {
    throw invalid();
  }
  const unregistered = list(row.unregistered, item => {
    const path = record(item).path;
    if (!validWorkspacePath(path)) throw invalid();
    return { path, ...binding(item) };
  });
  const unavailable = text(row.unavailable);
  return { root: row.root, hostRoot: row.hostRoot, workspaces: list(row.workspaces, workspace), unregistered, cells: list(row.cells, cell),
    ...(unavailable ? { unavailable } : {}) };
}

export function initResult(value: unknown): InitResult {
  const row = record(value);
  const profile = row.profile === null ? null : validProfile(row.profile) ? row.profile : undefined;
  if (profile === undefined) throw invalid();
  if (row.ok === false) return { ok: false, profile, error: text(row.error) || '初始化失败，未返回原因。' };
  const policy = row.memoryPolicy;
  if (row.ok !== true || typeof row.notesFile !== 'string' || (policy !== 'inserted' && policy !== 'unchanged' && policy !== 'unmapped')) {
    throw invalid();
  }
  return { ok: true, profile, notesFile: text(row.notesFile, 256), memoryPolicy: policy };
}

const folderStates = new Set<unknown>(['free', 'readonly', 'contains']);

export function workspaceFolders(value: unknown): WorkspaceFolders {
  const row = record(value);
  if (typeof row.truncated !== 'boolean') throw invalid();
  return { folders: list(row.folders, (item): WorkspaceFolder => {
    const { name, state } = record(item);
    if (!validFolderName(name) || !folderStates.has(state)) throw invalid();
    return { name, state: state as WorkspaceFolder['state'] };
  }), truncated: row.truncated };
}

export function workspaceAdded(value: unknown): WorkspaceAdded {
  const row = record(value);
  const errors = row.bindingErrors === undefined ? [] : list(row.bindingErrors, (item): BindingError => {
    const { profile, error, code } = record(item);
    if (!validProfile(profile)) throw invalid();
    const detail = text(code, 32);
    return { profile, error: text(error) || '未写入，未返回原因。', ...(detail ? { code: detail } : {}) };
  });
  return { workspace: workspace(row.workspace), init: list(row.init, initResult), ...(errors.length ? { bindingErrors: errors } : {}) };
}

/** A 409 from DELETE /api/workspaces names the Cells that still map the directory, or those whose config it cannot read. */
export function workspaceRemoval(status: number, value: unknown): WorkspaceRemoval | undefined {
  const row = record(value);
  if (status === 200) return row.removed === true ? { kind: 'removed' } : undefined;
  if (status !== 409) return;
  const named = (list: unknown): list is string[] => Array.isArray(list) && list.length > 0 && list.every(validProfile);
  if (named(row.profiles)) return { kind: 'mapped', error: text(row.error), profiles: row.profiles };
  if (named(row.unreadable)) return { kind: 'unreadable', error: text(row.error), profiles: row.unreadable };
}

export function projectCandidates(value: unknown): ProjectCandidates {
  const row = record(value);
  if (row.candidates === null) {
    if (row.reason !== 'unsupported' && row.reason !== 'unavailable') throw invalid();
    return { candidates: null, reason: row.reason };
  }
  return { candidates: list(row.candidates, item => {
    const { name, description } = record(item);
    if (!validProjectName(name)) throw invalid();
    const about = text(description, 500);
    return about ? { name, description: about } : { name };
  }) };
}

/** PUT /api/workspaces/binding: 200 saved, 422 a failed project check (nothing written), 409 pf or the workstation refused the write. */
export function bindingResult(status: number, value: unknown): BindingResult | undefined {
  const row = record(value);
  if (status === 200) return { kind: 'saved', workspace: workspace(row.workspace), init: row.init === null ? null : initResult(row.init) };
  if (status === 422 && Array.isArray(row.projects)) {
    const projects = row.projects.map(item => {
      const { name, ok } = record(item);
      if (typeof name !== 'string' || typeof ok !== 'boolean') throw invalid();
      return { name: name.slice(0, 64), ok };
    });
    return { kind: 'invalid', error: text(row.error), projects };
  }
  if (status === 409) {
    const code = text(row.code, 32);
    return { kind: 'conflict', error: text(row.error), ...(code ? { code } : {}), ...(row.source === 'pf' ? { source: 'pf' as const } : {}),
      ...(validProfile(row.cell) ? { cell: row.cell } : {}) };
  }
}
