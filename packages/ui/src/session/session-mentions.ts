import { agentName, agentPlace, agentsMark, butlerName, markWords, mentionMark } from '@polyforge/contract';
import type { SessionAgents } from '@polyforge/contract';
import type { AihubAgents, LocalAgent } from '@polyforge/contract/host';

export type SessionMention = { address: string; profile?: string; name: string; place: string };
export type AgentMention = { agent: string; name: string };
export type Mention = SessionMention | AgentMention;
export type MentionRow = SessionMention & { projects: string[]; at?: number; workItem?: string; started?: true };
export type AgentRow = AgentMention & { note: string };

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

const has = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase());

/** Must match as the AIHub's own search does. */
export function mentionMatches(row: MentionRow, query: string): boolean {
  const word = aihubWord(query);
  return [row.name, row.workItem ?? '', row.place, ...row.projects].some(text => has(text, query)) ||
    (word !== query && row.workItem !== undefined && has(row.workItem, word));
}

export function agentMentions(agents: SessionAgents['agents'], query: string): AgentRow[] {
  const found = agents.filter(({ id, name, note }) => [name, id, note].some(text => has(text, query)));
  return found.map(({ id, name, note }) => ({ agent: id, name, note }));
}

/** A quote after an @ would open a file token (file-fuzzy.ts). */
export const mentionText = (name: string) => `@${name.replace(/["\s]+/g, ' ').trim()} `;

const isAgent = (mention: Mention): mention is AgentMention => 'agent' in mention;
const isSession = (mention: Mention): mention is SessionMention => !isAgent(mention);

export const mentionKey = (mention: Mention): string => isAgent(mention) ? mention.agent : mention.address;
const shownName = (mention: Mention): string => isAgent(mention) ? mention.name : `${mention.name}（${mention.place}）`;
export const mentionLabel = (mention: Mention): string => `${isAgent(mention) ? '智能体' : markWords(mentionMark)} · ${shownName(mention)}`;

function carried(mention: Mention): Mention {
  if (isAgent(mention)) return { agent: mention.agent, name: mention.name };
  const { address, profile, name, place } = mention;
  return { address, ...(profile && { profile }), name, place };
}

export const addMention = (mentions: readonly Mention[] = [], mention: Mention): Mention[] =>
  mentions.some(item => mentionKey(item) === mentionKey(mention)) ? [...mentions] : [...mentions, carried(mention)];

const sessionLine = ({ name, place, address, profile }: SessionMention) =>
  `- ${name}（${place}），地址 ${address}：用 \`pf ${profile ? `--profile ${profile} ` : ''}msg send --to ${address} --text "要说的话"\` 联系，回信会送到本会话。`;
const agentLine = ({ name, agent }: AgentMention) =>
  `- ${name}，智能体编号 ${agent}：派它用 \`pf agent start --agent ${agent} --text "任务"\`；写进提示词或工作流时也写这个编号。`;

export type MentionList = { mark: string; mentions: Mention[] };
export function mentionLists(mentions: readonly Mention[]): MentionList[] {
  const lists = [
    { mark: mentionMark, mentions: mentions.filter(isSession) },
    { mark: agentsMark, mentions: mentions.filter(isAgent) },
  ];
  return lists.filter(list => list.mentions.length);
}
export const mentionsTitle = ({ mark, mentions }: MentionList): string => `${markWords(mark)} · ${mentions.map(shownName).join('、')}`;

export function mentionBlock(mentions: readonly Mention[]): string {
  const line = (mention: Mention) => isAgent(mention) ? agentLine(mention) : sessionLine(mention);
  const block = (list: MentionList) => [list.mark, ...list.mentions.map(line)].join('\n');
  return mentionLists(mentions).map(block).join('\n\n');
}

const sessionRow = '- .+（.+），地址 \\S+?：用 `pf (?:--profile \\S+ )?msg send --to \\S+ --text "要说的话"` 联系，回信会送到本会话。';
const agentRow = '- .+，智能体编号 \\S+?：派它用 `pf agent start --agent \\S+ --text "任务"`；写进提示词或工作流时也写这个编号。';
const listAtEnd = (mark: string, row: string) => new RegExp(`(?:^|\\n\\n)${mark}\\n(${row}(?:\\n${row})*)$`, 'u');
const sessionsAtEnd = listAtEnd(mentionMark, sessionRow);
const agentsAtEnd = listAtEnd(agentsMark, agentRow);

const readSessions = (rows: string): SessionMention[] =>
  [...rows.matchAll(/^- (.+)（(.+)），地址 (\S+?)：用 `pf (?:--profile (\S+) )?/gmu)]
    .map(([, name, place, address, profile]) => ({ address: address!, ...(profile && { profile }), name: name!, place: place! }));
const readAgents = (rows: string): AgentMention[] =>
  [...rows.matchAll(/^- (.+)，智能体编号 (\S+?)：派它用 /gmu)].map(([, name, agent]) => ({ agent: agent!, name: name! }));

export type SplitMentions = { own: string; lists: (MentionList & { rows: string })[] };
export function splitMentions(text: string): SplitMentions {
  const agents = agentsAtEnd.exec(text);
  const before = agents ? text.slice(0, agents.index) : text;
  const sessions = sessionsAtEnd.exec(before);
  return {
    own: sessions ? before.slice(0, sessions.index) : before,
    lists: [
      ...sessions ? [{ mark: mentionMark, mentions: readSessions(sessions[1]!), rows: sessions[1]! }] : [],
      ...agents ? [{ mark: agentsMark, mentions: readAgents(agents[1]!), rows: agents[1]! }] : [],
    ],
  };
}

const cutInside = (mark: string, row: string) => `${mark}(?:\\n(?:${row}\\n[\\s\\S]*|.*))?`;
const listCut = new RegExp(`(?:^|\\n\\n)(?:${cutInside(mentionMark, sessionRow)}|${cutInside(agentsMark, agentRow)})$`, 'u');
export function beforeCutList(text: string): { own: string; title: string } | undefined {
  const cut = listCut.exec(text);
  if (!cut) return;
  return { own: text.slice(0, cut.index), title: markWords(cut[0].includes(mentionMark) ? mentionMark : agentsMark) };
}
