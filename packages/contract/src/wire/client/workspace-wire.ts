// Reads the workstation's workspace replies (/api/workspaces…, wave2 plan §2) into the
// shapes of ./workspaces.ts and ./contract.ts. Anything that does not match is refused
// whole: the shell then shows a read error instead of a partial workspace list.
import type { Binding, BindingConflict, BuiltinState, CellRef, InitResult, Workspace, WorkspaceBrowse, WorkspaceBrowseEntry, WorkspaceDirectoryVerdict, WorkspaceFolder, WorkspaceFolderDeleted, WorkspaceIndex, WorkspaceProtectedReason, WorkspaceRef } from '../../index.ts';
import type { BindingResult, ProjectCandidates, WorkspaceDeregistered } from './contract.ts';
import { validProfile } from './jobs-wire.ts';
import { isCount, record } from './wire.ts';

const invalid = () => new Error('主机返回了无效的工作空间数据。');
const text = (value: unknown, max = 2000) => typeof value === 'string' ? value.slice(0, max) : '';

export const validWorkspacePath = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');
export const validNativeWorkspacePath = (value: unknown): value is string =>
  validWorkspacePath(value) && value.isWellFormed() && !/["\\\x00-\x1f\x7f]/.test(value) &&
  (value === '/' || value.slice(1).split('/').every(part => part && part !== '.' && part !== '..'));
export const validBrowseWorkspacePath = (value: unknown): value is string =>
  validWorkspacePath(value) && (value === '/' || value.slice(1).split('/').every(part => part !== '.' && part !== '..'));
/** An AIHub project name as a Cell maps it (`[workspace."<path>"] projects=a,b`). */
export const validProjectName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
const validName = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 64 && !/\p{Cc}/u.test(value);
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
  const { path, name, bindings, disabled } = record(value);
  if (!validWorkspacePath(path) || !validName(name) || (disabled !== undefined && disabled !== true)) throw invalid();
  return { path, name, bindings: list(bindings, binding), ...(disabled ? { disabled } : {}) };
}

const builtinStates = new Set<unknown>(['running', 'starting', 'stopped', 'failed', 'disabled', 'unknown']);

function cell(value: unknown): CellRef {
  const { profile, state, configHash, unreadable, builtin, placeholder } = record(value);
  if (!validProfile(profile) || !cellStates.has(state) || (configHash !== null && typeof configHash !== 'string') ||
      (unreadable !== undefined && typeof unreadable !== 'boolean') || (builtin !== undefined && !builtinStates.has(builtin)) ||
      (placeholder !== undefined && placeholder !== true)) throw invalid();
  return { profile, state: state as CellRef['state'], configHash, ...(unreadable ? { unreadable } : {}),
    ...(builtin !== undefined ? { builtin: builtin as BuiltinState } : {}), ...(placeholder ? { placeholder } : {}) };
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

export function workspaceRegistered(value: unknown): Workspace {
  const result = workspace(record(value).workspace);
  if (!validNativeWorkspacePath(result.path)) throw invalid();
  return result;
}

export function workspaceDeregistered(value: unknown): WorkspaceDeregistered {
  const row = record(value);
  if (row.deregistered !== true || !isCount(row.sessions)) throw invalid();
  return { deregistered: true, sessions: row.sessions };
}

const directoryStates = new Set<unknown>(['ok', 'registered', 'protected', 'contains-registered', 'inside-registered']);
const protectedReasons = new Set<unknown>(['root', 'system', 'home', 'host-install', 'host-state', 'pf-config', 'library', 'mac-home', 'name-invalid']);

type PathCheck = (value: unknown) => value is string;
function workspaceRef(value: unknown, check: PathCheck): WorkspaceRef {
  const { path, name } = record(value);
  if (!check(path) || !validName(name)) throw invalid();
  return { path, name };
}

function directoryVerdict(value: unknown, check: PathCheck): WorkspaceDirectoryVerdict {
  const row = record(value);
  if (!directoryStates.has(row.state)) throw invalid();
  if (row.state === 'ok') return { state: 'ok' };
  if (row.state === 'protected') {
    if (!protectedReasons.has(row.reason)) throw invalid();
    return { state: 'protected', reason: row.reason as WorkspaceProtectedReason };
  }
  if (row.state === 'registered') return { state: 'registered', workspace: workspaceRef(row.workspace, check) };
  if (row.state === 'inside-registered') return { state: 'inside-registered', workspace: workspaceRef(row.workspace, check) };
  const workspaces = list(row.workspaces, item => workspaceRef(item, check));
  if (!workspaces.length) throw invalid();
  return { state: 'contains-registered', workspaces };
}

function browseEntry(value: unknown): WorkspaceBrowseEntry {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name || new TextEncoder().encode(row.name).length > 255 ||
      /^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(row.name) ||
      !validBrowseWorkspacePath(row.path) || typeof row.enterable !== 'boolean' ||
      (row.link !== undefined && row.link !== true)) throw invalid();
  return { ...directoryVerdict(row, validBrowseWorkspacePath), name: row.name, path: row.path, enterable: row.enterable,
    ...(row.link && { link: true }) };
}

export function workspaceBrowse(value: unknown): WorkspaceBrowse {
  const row = record(value);
  if (!validBrowseWorkspacePath(row.path) || !validBrowseWorkspacePath(row.home) ||
      (row.parent !== null && !validBrowseWorkspacePath(row.parent)) ||
      typeof row.hidden !== 'boolean' || typeof row.truncated !== 'boolean') throw invalid();
  return { ...directoryVerdict(row, validBrowseWorkspacePath), path: row.path, home: row.home, parent: row.parent, hidden: row.hidden,
    truncated: row.truncated, entries: list(row.entries, browseEntry) };
}

export function workspaceFolder(value: unknown): WorkspaceFolder {
  const row = record(value);
  if (!validNativeWorkspacePath(row.path)) throw invalid();
  return { ...directoryVerdict(row, validNativeWorkspacePath), path: row.path };
}

export function workspaceFolderDeleted(value: unknown): WorkspaceFolderDeleted {
  const row = record(value);
  if (row.deleted !== true || !validBrowseWorkspacePath(row.path)) throw invalid();
  return { deleted: true, path: row.path };
}

function conflict(value: unknown): BindingConflict {
  const { profile, project, path, name } = record(value);
  if (!validProfile(profile) || !validProjectName(project) || !validWorkspacePath(path) || (name !== null && !validName(name))) throw invalid();
  return { profile, project, path, name };
}

export function projectCandidates(value: unknown): ProjectCandidates {
  const row = record(value);
  if (row.candidates === null) {
    if (row.reason !== 'unavailable' && row.reason !== 'stopped') throw invalid();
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
  if (status === 200) {
    return { kind: 'saved', workspace: workspace(row.workspace), init: row.init === null ? null : initResult(row.init),
      configHash: typeof row.configHash === 'string' && row.configHash.length <= 128 ? row.configHash : null };
  }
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
    const conflicts = row.conflicts === undefined ? [] : list(row.conflicts, conflict);
    return { kind: 'conflict', error: text(row.error), ...(code ? { code } : {}), ...(row.source === 'pf' ? { source: 'pf' as const } : {}),
      ...(conflicts.length ? { conflicts } : {}) };
  }
}
