// The built-in AIHub's first use (plan-builtin-aihub §7.4, §7.5, P2), the parts without a page: when the first-use
// prompt shows (AihubIntro.tsx) and the project name 「新建项目〈目录名〉并绑定」 offers (SettingsWorkspaces.tsx).
import type { WorkspaceIndex } from '../../shared/workspaces.ts';
import type { HostAihub } from './aihub-client.ts';

/** A new project's name, as AIHub takes it (workstation/service/projects.ts, SettingsProjects.tsx). */
export const newProjectName = /^[a-z0-9][a-z0-9-_]{0,39}$/;

/**
 * The built-in AIHub's Cell while it is in its first use: it runs (no start or stop under way, not a foreign default
 * Cell), the workspace index names it and reads its mappings, and no workspace or unregistered directory maps a
 * project of it. Undefined otherwise.
 */
export function firstUseProfile(hub: HostAihub | undefined, index: WorkspaceIndex | undefined): string | undefined {
  if (!hub?.supported || hub.state !== 'running' || hub.pending || hub.identity === 'foreign') return;
  if (!index || index.unavailable) return;
  const cell = index.cells.find(row => row.builtin);
  if (!cell || cell.unreadable) return;
  const bound = [...index.workspaces.flatMap(workspace => workspace.bindings), ...index.unregistered]
    .some(binding => binding.profile === cell.profile && binding.projects.length);
  return bound ? undefined : cell.profile;
}

/**
 * The project name offered for a folder: lower case, each run of other characters one `-`, at most 40; undefined when
 * nothing of the name is left (a name in Chinese, say).
 */
export function suggestedProject(folder: string): string | undefined {
  const name = folder.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/-+$/, '');
  return newProjectName.test(name) ? name : undefined;
}
