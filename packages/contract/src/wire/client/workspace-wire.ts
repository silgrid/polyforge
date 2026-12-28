import type { InitResult, Workspace, WorkspaceBrowse, WorkspaceFolder, WorkspaceFolderDeleted, WorkspaceIndex } from '../../index.ts';
import type { BindingResult, ProjectCandidates, WorkspaceDeregistered } from './contract.ts';

export const validWorkspacePath = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');
export const validNativeWorkspacePath = (value: unknown): value is string =>
  validWorkspacePath(value) && value.isWellFormed() && !/["\\\x00-\x1f\x7f]/.test(value) &&
  (value === '/' || value.slice(1).split('/').every(part => part && part !== '.' && part !== '..'));
export const validBrowseWorkspacePath = (value: unknown): value is string =>
  validWorkspacePath(value) && (value === '/' || value.slice(1).split('/').every(part => part !== '.' && part !== '..'));

export const workspace = (value: unknown) => value as Workspace;
export const workspaceIndex = (value: unknown) => value as WorkspaceIndex;
export const workspaceRegistered = (value: unknown) => (value as { workspace: Workspace }).workspace;
export const workspaceDeregistered = (value: unknown) => value as WorkspaceDeregistered;
export const workspaceBrowse = (value: unknown) => value as WorkspaceBrowse;
export const workspaceFolder = (value: unknown) => value as WorkspaceFolder;
export const workspaceFolderDeleted = (value: unknown) => value as WorkspaceFolderDeleted;
export const projectCandidates = (value: unknown) => value as ProjectCandidates;

export function initResult(value: unknown): InitResult {
  const result = value as InitResult;
  return result.ok ? result : { ...result, error: result.error || '初始化失败，未返回原因。' };
}

/** 200 saved, 422 a failed project check (nothing written), 409 pf or the workstation refused the write. */
export function bindingResult(status: number, value: unknown): BindingResult | undefined {
  if (status === 200) {
    const saved = value as Omit<Extract<BindingResult, { kind: 'saved' }>, 'kind'>;
    return { ...saved, kind: 'saved', init: saved.init && initResult(saved.init) };
  }
  if (status === 422) return { ...value as Omit<Extract<BindingResult, { kind: 'invalid' }>, 'kind'>, kind: 'invalid' };
  if (status === 409) return { ...value as Omit<Extract<BindingResult, { kind: 'conflict' }>, 'kind'>, kind: 'conflict' };
}
