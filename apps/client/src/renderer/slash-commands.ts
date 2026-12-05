// The composer's 「/」 palette (owner 2026-12-03, polyforge#286 dev.30): the page's own commands, the session's commands
// the host lists (get_commands), and the palette's filter, ported from pi-web (components/ChatInput.tsx).
import type { SessionCommand } from '@polyforge/shared';

/** A command the page runs itself: /compact through the message (the host compacts), /model and /new in the page. */
export type BuiltinCommand = { name: 'compact' | 'model' | 'new'; description: string; source: 'builtin' };
export type PaletteCommand = SessionCommand | BuiltinCommand;
type Source = PaletteCommand['source'];

export const builtinCommands: readonly BuiltinCommand[] = [
  { name: 'compact', description: '压缩上下文；按 Tab 补全后可以写压缩说明', source: 'builtin' },
  { name: 'model', description: '选择模型', source: 'builtin' },
  { name: 'new', description: '新建会话', source: 'builtin' },
];

const sourceOrder: Record<Source, number> = { builtin: 0, extension: 1, command: 2, skill: 3 };
const sourceLabels: Record<Source, string> = { builtin: '内置', extension: '扩展', command: '命令', skill: '技能' };
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * The page's commands, then the session's; a session command named like one of the page's is the page's. `canCompact`
 * false: the host offers the session none of the Harness's commands (its `unavailable`: a restricted permission profile,
 * the workflow-author session), whose runtime refuses /compact too (SLASHFIX B1).
 */
export function paletteCommands(session: readonly SessionCommand[], { canCreate, canCompact = true }: { canCreate: boolean; canCompact?: boolean }): PaletteCommand[] {
  const own = builtinCommands.filter(command => (command.name !== 'new' || canCreate) && (command.name !== 'compact' || canCompact));
  return [...own, ...session.filter(command => !own.some(builtin => builtin.name === command.name))];
}

/** The palette's query, lower-cased: the draft is one word after a slash at its very start. null: the palette is closed. */
export function slashQuery(draft: string): string | null {
  return draft.startsWith('/') && !/\s/.test(draft.slice(1)) ? draft.slice(1).toLowerCase() : null;
}

/**
 * How choosing `command` from the palette acts on `draft`: Tab writes `/name ` into the box; Enter runs one of the page's
 * own only when the draft is that command typed out (pi-web's submitsSlashCommandOnEnter), so 「/」 then Enter runs
 * nothing; a tap runs /model and /new, and writes /compact into the box (it can take instructions, and cannot be undone).
 */
export function choiceRuns(command: PaletteCommand, draft: string, how: 'tab' | 'enter' | 'tap'): boolean {
  if (command.source !== 'builtin') return false;
  return how === 'enter' ? draft.trim() === `/${command.name}` : how === 'tap' && command.name !== 'compact';
}

/**
 * A draft that is one of the page's commands among `available`, to run instead of sending: `/compact` with the rest as
 * its instructions, `/model` and `/new` alone.
 */
export function builtinDraft(draft: string, available: readonly PaletteCommand[]): { name: BuiltinCommand['name']; argument: string } | undefined {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(draft.trim());
  const command = match && available.find(item => item.source === 'builtin' && item.name === match[1]);
  if (!match || !command || command.source !== 'builtin') return;
  const argument = match[2]?.trim() ?? '';
  return argument && command.name !== 'compact' ? undefined : { name: command.name, argument };
}

// Pi's TUI matches a skill by its bare name, so `/copy` finds `skill:copy-text` by prefix; the full `skill:<name>` still
// matches a query that spells the prefix.
function rank(command: PaletteCommand, query: string): number {
  const name = command.name.toLowerCase();
  const bare = command.source === 'skill' && name.startsWith('skill:') ? name.slice('skill:'.length) : name;
  if (bare === query || name === query) return 0;
  if (bare.startsWith(query) || name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}

/**
 * The palette's matches for a lower-cased query: by name (exact, prefix, substring), and by description only when no
 * name matches, so `/copy` does not list every skill whose description says "copy". Then by source and name.
 */
export function filterCommands(commands: readonly PaletteCommand[], query: string): PaletteCommand[] {
  const ranked = commands.map(command => ({ command, rank: rank(command, query) }));
  const byName = ranked.filter(item => item.rank < 3);
  const matches = byName.length ? byName : ranked.filter(({ command }) => (command.description ?? '').toLowerCase().includes(query));
  return matches.sort((a, b) => a.rank - b.rank || sourceOrder[a.command.source] - sourceOrder[b.command.source] ||
    collator.compare(a.command.name, b.command.name)).map(item => item.command);
}

/** The matches by source, each with its place in `ordered`: the order the palette shows and the arrow keys walk. */
export function groupCommands(commands: readonly PaletteCommand[]) {
  let index = 0;
  const groups = (Object.keys(sourceOrder) as Source[]).map(source => ({
    source, label: sourceLabels[source],
    items: commands.filter(command => command.source === source).map(command => ({ command, index: index++ })),
  })).filter(group => group.items.length);
  return { groups, ordered: groups.flatMap(group => group.items.map(item => item.command)) };
}
