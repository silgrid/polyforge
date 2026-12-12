import { newProjectName } from '../../../../../packages/contract/src/index.ts';
// The project name 「新建项目〈目录名〉并绑定」 offers (SettingsWorkspaces.tsx).

/**
 * The project name offered for a folder: lower case, each run of other characters one `-`, at most 40; undefined when
 * nothing of the name is left (a name in Chinese, say).
 */
export function suggestedProject(folder: string): string | undefined {
  const name = folder.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/-+$/, '');
  return newProjectName.test(name) ? name : undefined;
}
