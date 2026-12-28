// The Cell that is the host's built-in AIHub has its own name; any other Cell goes by its profile.
import type { BuiltinState } from '@polyforge/contract';
import type { BadgeTone } from './settings/ui.tsx';

type NamedCell = { profile: string; builtin?: unknown };

export const builtinName = '内置 AIHub';

const builtinCell = (cells: readonly NamedCell[] | undefined, profile: string) =>
  Boolean(cells?.some(cell => cell.profile === profile && cell.builtin));

export const aihubName = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : `AIHub ${profile}`;

/** By its own builtin mark. */
export const cellName = (cell: NamedCell) => cell.builtin ? builtinName : `AIHub ${cell.profile}`;

/** The pickers' short form. */
export const projectLabel = (cells: readonly NamedCell[] | undefined, profile: string, project: string) =>
  builtinCell(cells, profile) ? `${builtinName}·${project}` : `${profile}.${project}`;

/** For the pickers. */
export const cellLabel = (cells: readonly NamedCell[] | undefined, profile: string) =>
  builtinCell(cells, profile) ? builtinName : profile;

const builtinStateText: Record<Exclude<BuiltinState, 'unknown'>, string> = {
  running: '运行中', starting: '启动中', stopped: '已停止', failed: '故障', disabled: '未启用',
};
const builtinStateTone: Partial<Record<BuiltinState, BadgeTone>> = { running: 'blue', starting: 'amber', failed: 'red' };

/** None while the state is unknown. */
export function builtinBadge(state: BuiltinState | undefined): { text: string; tone?: BadgeTone } | undefined {
  if (!state || state === 'unknown') return undefined;
  return { text: builtinStateText[state], tone: builtinStateTone[state] };
}
