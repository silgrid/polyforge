import { agentName, agentPlace, butlerName, mentionMark } from '@polyforge/contract';
import type { AihubAgents, LocalAgent } from '@polyforge/contract/host';

export type SessionMention = { address: string; profile?: string; name: string; place: string };
export type MentionRow = SessionMention & { projects: string[]; at?: number; workItem?: string; started?: true };

const autoName = 40;
const oneLine = (name: string) => name.replace(/\s+/g, ' ').trim();

export function localMentions(agents: readonly LocalAgent[], self: string): MentionRow[] {
  return agents.filter(agent => agent.session !== self).map(agent => ({
    address: agent.address, place: '本机', projects: agent.projects, ...(agent.lastMessageAt !== undefined && { at: agent.lastMessageAt }),
    ...(agent.workItem && { workItem: agent.workItem }),
    ...(agent.startedBy && { started: true as const }),
    name: agent.role === 'butler' ? agent.workItem ? butlerName(agent.workItem) : '票管家'
      : agent.title ?? Array.from(oneLine(agent.name)).slice(0, autoName).join(''),
  })).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

export function visibleLocalMentions(rows: readonly MentionRow[], query: string): MentionRow[] {
  if (query.trim() === '') return rows.filter(row => !row.started);
  return rows.filter(row => mentionMatches(row, query));
}

export function aihubMentions({ agents, me, profile }: AihubAgents): MentionRow[] {
  return agents.map(agent => ({
    address: `${agent.address}@aihub`, ...(profile && { profile }),
    name: agentName(agent), place: agentPlace(agent, me),
    projects: agent.projects ?? [], at: Date.parse(agent.last_active_at), ...(agent.work_item && { workItem: agent.work_item }),
  }));
}

export function aihubWord(query: string): string {
  const butler = /^(\S*#\d+)?\s*的?票管家$/.exec(query.trim());
  return butler ? butler[1] ?? '#' : query;
}

/** Must match as the AIHub's own search does. */
export function mentionMatches(row: MentionRow, query: string): boolean {
  const word = aihubWord(query);
  const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());
  return [row.name, row.workItem ?? '', row.place, ...row.projects].some(text => has(text, query)) ||
    (word !== query && row.workItem !== undefined && has(row.workItem, word));
}

/** A quote after an @ would open a file token (file-fuzzy.ts). */
export const mentionText = (name: string) => `@${name.replace(/["\s]+/g, ' ').trim()} `;

export const addMention = (mentions: readonly SessionMention[] = [], { address, profile, name, place }: SessionMention): SessionMention[] =>
  mentions.some(item => item.address === address) ? [...mentions] : [...mentions, { address, ...(profile && { profile }), name, place }];

const mentionRow = '- .+（.+），地址 \\S+?：用 `pf (?:--profile \\S+ )?msg send --to \\S+ --text "要说的话"` 联系，回信会送到本会话。';
/** A turn's text is cut to its first 800 characters, which can end inside the list. */
export const mentionsCut = new RegExp(`(?:^|\\n\\n)${mentionMark}\\n${mentionRow}\\n[\\s\\S]*$`, 'u');
export const mentionsAtEnd = new RegExp(`(?:^|\\n\\n)${mentionMark}\\n(${mentionRow}(?:\\n${mentionRow})*)$`, 'u');

export const readMentions = (rows: string): SessionMention[] =>
  [...rows.matchAll(/^- (.+)（(.+)），地址 (\S+?)：用 `pf (?:--profile (\S+) )?/gmu)]
    .map(([, name, place, address, profile]) => ({ address: address!, ...(profile && { profile }), name: name!, place: place! }));

export function mentionBlock(mentions: readonly SessionMention[]): string {
  if (!mentions.length) return '';
  return [mentionMark, ...mentions.map(({ name, place, address, profile }) =>
    `- ${name}（${place}），地址 ${address}：用 \`pf ${profile ? `--profile ${profile} ` : ''}msg send --to ${address} --text "要说的话"\` 联系，回信会送到本会话。`)].join('\n');
}
