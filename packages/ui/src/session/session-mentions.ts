// The sessions the composer's 「@」 menu offers beside the files, and what a chosen one adds to the message: the message
// still goes to this session, whose AI writes to the chosen one with `pf msg`.
import type { AihubAgents, LocalAgent } from '@polyforge/contract/host';

/** A session or a ticket's butler chosen with 「@」. `profile`: the AIHub it was found on, where several are connected. */
export type SessionMention = { address: string; profile?: string; name: string; place: string };
export type MentionRow = SessionMention & { projects: string[]; at?: number; workItem?: string };

const autoName = 40;
/** A first message, which names a session nobody named, may hold line breaks. */
const oneLine = (name: string) => name.replace(/\s+/g, ' ').trim();
const butlerName = (workItem: string) => `#${workItem.slice(workItem.lastIndexOf('#') + 1)} 的票管家`;

/** This host's sessions and butlers but `self` (a session id), the latest active first. */
export function localMentions(agents: readonly LocalAgent[], self: string): MentionRow[] {
  return agents.filter(agent => agent.session !== self).map(agent => ({
    address: agent.address, place: '本机', projects: agent.projects, ...(agent.lastMessageAt !== undefined && { at: agent.lastMessageAt }),
    ...(agent.workItem && { workItem: agent.workItem }),
    name: agent.role === 'butler' ? agent.workItem ? butlerName(agent.workItem) : '票管家'
      : agent.title ?? Array.from(oneLine(agent.name)).slice(0, autoName).join(''),
  })).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

export function aihubMentions({ agents, me, profile }: AihubAgents): MentionRow[] {
  return agents.map(agent => ({
    address: `${agent.address}@aihub`, ...(profile && { profile }),
    name: agent.work_item ? butlerName(agent.work_item) : oneLine(agent.name ?? '') || '未命名会话',
    place: agent.user_id === me ? `我的 ${agent.machine_name}` : `${agent.user_name} · ${agent.machine_name}`,
    projects: agent.projects ?? [], at: Date.parse(agent.last_active_at), ...(agent.work_item && { workItem: agent.work_item }),
  }));
}

/**
 * What the AIHub is asked for `query`: it knows a butler by `<project>#<seq>`, not by the words the menu shows, so those
 * leave the ticket's number, or the # every ticket has; its answer is then matched here (mentionMatches).
 */
export function aihubWord(query: string): string {
  const butler = /^(\S*#\d+)?\s*的?票管家$/.exec(query.trim());
  return butler ? butler[1] ?? '#' : query;
}

/** Whether what follows the @ finds the row, by its name, ticket, place or project — as the AIHub's own search does. */
export function mentionMatches(row: MentionRow, query: string): boolean {
  const word = aihubWord(query);
  const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());
  return [row.name, row.workItem ?? '', row.place, ...row.projects].some(text => has(text, query)) ||
    (word !== query && row.workItem !== undefined && has(row.workItem, word));
}

/** The name as it stands in the message: a quote after an @ would open a file token (file-fuzzy.ts). */
export const mentionText = (name: string) => `@${name.replace(/["\s]+/g, ' ').trim()} `;

export const addMention = (mentions: readonly SessionMention[] = [], { address, profile, name, place }: SessionMention): SessionMention[] =>
  mentions.some(item => item.address === address) ? [...mentions] : [...mentions, { address, ...(profile && { profile }), name, place }];

/** The block after the message that tells this session's AI how to reach each chosen session. */
export function mentionBlock(mentions: readonly SessionMention[]): string {
  if (!mentions.length) return '';
  return ['［要联系的会话］', ...mentions.map(({ name, place, address, profile }) =>
    `- ${name}（${place}），地址 ${address}：用 \`pf ${profile ? `--profile ${profile} ` : ''}msg send --to ${address} --text "要说的话"\` 联系，回信会送到本会话。`)].join('\n');
}
