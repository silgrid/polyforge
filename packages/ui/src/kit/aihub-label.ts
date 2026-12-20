// How the pages name an AIHub and its projects (D1, owner 2026-12-02): the Cell that is the host's built-in AIHub
// reads 「内置 AIHub」; any other Cell by its profile.
import type { Binding, BuiltinState } from '@polyforge/contract';
import { newProjectName } from '@polyforge/contract';
import type { BadgeTone } from './settings/ui.tsx';

type NamedCell = { profile: string; builtin?: unknown };

/** The built-in AIHub's name on every page. */
export const builtinName = '内置 AIHub';

const builtinCell = (cells: readonly NamedCell[] | undefined, profile: string) =>
  Boolean(cells?.some(cell => cell.profile === profile && cell.builtin));

/** 「内置 AIHub」 or 「AIHub <profile>」. */
export const aihubName = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : `AIHub ${profile}`;

/** A single Cell's name from its own builtin mark: 「内置 AIHub」 or 「AIHub <profile>」. */
export const cellName = (cell: NamedCell) => cell.builtin ? builtinName : `AIHub ${cell.profile}`;

/** A project in the pickers' short form `<profile>.<项目>` (owner 2026-12-01); the built-in AIHub's reads 「内置 AIHub·项目」. */
export const projectLabel = (cells: readonly NamedCell[] | undefined, profile: string, project: string) =>
  builtinCell(cells, profile) ? `${builtinName}·${project}` : `${profile}.${project}`;

/** A Cell in the pickers: 「内置 AIHub」 or its profile. */
export const cellLabel = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : profile;

/** A workspace's mapped projects, 「<AIHub>·<项目>」 each. */
export const mappedProjects = (cells: readonly NamedCell[] | undefined, bindings: readonly Binding[]) =>
  bindings.flatMap(binding => binding.projects.map(project => `${aihubName(cells, binding.profile)}·${project}`));

const builtinStateText: Record<BuiltinState, string> = {
  running: '运行中', starting: '启动中', stopped: '已停止', failed: '故障', disabled: '未启用', unknown: '状态未知',
};
const builtinStateTone: Partial<Record<BuiltinState, BadgeTone>> = { running: 'blue', starting: 'amber', failed: 'red' };

/** The badge of the built-in AIHub, from the workspace index's cached state; none while it is unknown. */
export function builtinBadge(state: BuiltinState | undefined): { text: string; tone?: BadgeTone } | undefined {
  return state ? { text: builtinStateText[state], tone: builtinStateTone[state] } : undefined;
}

/**
 * The project name offered for a folder (「新建项目〈目录名〉并绑定」): lower case, each run of other characters one `-`,
 * at most 40; undefined when nothing of the name is left (a name in Chinese, say).
 */
export function suggestedProject(folder: string): string | undefined {
  const name = folder.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/-+$/, '');
  return newProjectName.test(name) ? name : undefined;
}
