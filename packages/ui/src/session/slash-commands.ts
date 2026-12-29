import type { SessionCommand } from '@polyforge/contract';

export type BuiltinCommand = { name: 'compact' | 'model' | 'new' | 'reload'; description: string; source: 'builtin' };
export type PaletteCommand = SessionCommand | BuiltinCommand;
type Source = PaletteCommand['source'];

export const builtinCommands: readonly BuiltinCommand[] = [
  { name: 'compact', description: '压缩上下文；按 Tab 补全后可以写压缩说明', source: 'builtin' },
  { name: 'model', description: '选择模型', source: 'builtin' },
  { name: 'new', description: '新建会话', source: 'builtin' },
  { name: 'reload', description: '重新加载插件和 MCP，对话接着聊', source: 'builtin' },
];

const sourceOrder: Record<Source, number> = { builtin: 0, extension: 1, command: 2, skill: 3 };
const sourceLabels: Record<Source, string> = { builtin: '内置', extension: '扩展', command: '命令', skill: '技能' };
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function paletteCommands(session: readonly SessionCommand[], { canCreate, canCompact = true, canReload = true }:
  { canCreate: boolean; canCompact?: boolean; canReload?: boolean }): PaletteCommand[] {
  const offered = { compact: canCompact, model: true, new: canCreate, reload: canReload };
  const own = builtinCommands.filter(command => offered[command.name]);
  return [...own, ...session.filter(command => !own.some(builtin => builtin.name === command.name))];
}

export function slashQuery(draft: string): string | null {
  return draft.startsWith('/') && !/\s/.test(draft.slice(1)) ? draft.slice(1).toLowerCase() : null;
}

export function choiceRuns(command: PaletteCommand, draft: string, how: 'tab' | 'enter' | 'tap'): boolean {
  if (command.source !== 'builtin') return false;
  return how === 'enter' ? draft.trim() === `/${command.name}` : how === 'tap' && command.name !== 'compact';
}

export function builtinDraft(draft: string, available: readonly PaletteCommand[]): { name: BuiltinCommand['name']; argument: string } | undefined {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(draft.trim());
  const command = match && available.find(item => item.source === 'builtin' && item.name === match[1]);
  if (!match || !command || command.source !== 'builtin') return;
  const argument = match[2]?.trim() ?? '';
  return argument && command.name !== 'compact' ? undefined : { name: command.name, argument };
}

function rank(command: PaletteCommand, query: string): number {
  const name = command.name.toLowerCase();
  const bare = command.source === 'skill' && name.startsWith('skill:') ? name.slice('skill:'.length) : name;
  if (bare === query || name === query) return 0;
  if (bare.startsWith(query) || name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}

export function filterCommands(commands: readonly PaletteCommand[], query: string): PaletteCommand[] {
  const ranked = commands.map(command => ({ command, rank: rank(command, query) }));
  const byName = ranked.filter(item => item.rank < 3);
  const matches = byName.length ? byName : ranked.filter(({ command }) => (command.description ?? '').toLowerCase().includes(query));
  return matches.sort((a, b) => a.rank - b.rank || sourceOrder[a.command.source] - sourceOrder[b.command.source] ||
    collator.compare(a.command.name, b.command.name)).map(item => item.command);
}

export function groupCommands(commands: readonly PaletteCommand[]) {
  let index = 0;
  const groups = (Object.keys(sourceOrder) as Source[]).map(source => ({
    source, label: sourceLabels[source],
    items: commands.filter(command => command.source === source).map(command => ({ command, index: index++ })),
  })).filter(group => group.items.length);
  return { groups, ordered: groups.flatMap(group => group.items.map(item => item.command)) };
}
