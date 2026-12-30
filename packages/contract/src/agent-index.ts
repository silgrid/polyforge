export type AgentRoundState = 'pending' | 'waiting' | 'working' | 'answered' | 'stopped' | 'undelivered' | 'done' | 'drafted' | 'unwritten' | 'sent';

export type AgentParty = {
  mine: boolean; person?: string;
  chat?: string;
  agent?: 'session' | 'butler';
  name?: string;
  wi?: string; workItem?: string;
  host?: string;
  session?: string;
};

export function partyName({ mine, person = '', chat, agent, name, workItem, host }: AgentParty, letter = false): string {
  if (chat !== undefined) return `和${chat}的聊天`;
  const whose = mine ? '' : `${person}的`;
  if (!agent) return mine ? '你' : person;
  if (agent === 'butler') return `${whose}${mine || !workItem ? '' : ' '}${workItem ? `#${workItem.slice(workItem.lastIndexOf('#') + 1)} 的` : ''}票管家`;
  if (!mine) return name ? `${whose}${letter ? '会话' : ''}「${name}」` : `${whose}会话`;
  return `${name ?? '未命名会话'}${host ? `（${host}）` : ''}`;
}

/** What is done about a letter, for the side that waits for its answer; `busy` and `idle` once it stopped without one. */
export type AgentProgress = {
  state: 'queued' | 'working' | 'awaiting' | 'lost' | 'busy' | 'idle'; since: string;
  said?: string; tools?: number; command?: string;
};
export type LetterStanding = { progress?: AgentProgress; answer?: 'answered' | 'stopped' | 'unreachable' };
export const stoppedLetterPrefix = 'msg_stopped-';

function lasted(since: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(since)) / 60_000);
  return minutes < 1 ? '不到 1 分钟' : minutes < 60 ? `已 ${minutes} 分钟` : `已 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function agentStateWords(state: string | undefined, since: string | undefined, now: number): string {
  const word = state === 'busy' ? '在忙' : state === 'awaiting' ? '在等主人确认' : state === 'lost' ? '主机失联' : '空闲';
  return since === undefined ? word : `${word}，${lasted(since, now)}`;
}

export function progressWords({ state, since, command }: AgentProgress, now: number, short = false): string {
  const time = lasted(since, now);
  switch (state) {
    case 'busy': case 'idle': return `它的会话现在${agentStateWords(state, since, now)}`;
    case 'lost': return `${short ? '失联' : '对方主机失联'}，${time}`;
    case 'queued': return `${short ? '' : '对方在忙别的，'}还没轮到，${time}`;
    case 'awaiting': return `${short ? '等确认' : '在等对方主人确认'}，${time}`;
    case 'working': return `对方在做，${time}${!short && command && now - Date.parse(command) >= 60_000 ? ` · 正在运行命令，${lasted(command, now)}` : ''}`;
  }
}

export type AgentRound = {
  id: string; profile?: string; draft?: true; title: string; from: AgentParty; to: AgentParty; state: AgentRoundState;
  gone?: string; returned?: string; reading?: true; byStarter?: true; lastId: string; lastAt: string; progress?: AgentProgress;
};
export type AgentRoundLetter = { id: string; at?: string; text: string; from: AgentParty; undelivered?: true };

export const agentRoundGroups = ['pending', 'away', 'local', 'done'] as const;
export type AgentRoundGroup = typeof agentRoundGroups[number];

export type AgentNotice = { id: string; at: string; text: string; read: boolean; wi?: string; slug?: string; reason?: string; session?: string };

export type AgentIndex = {
  groups: Partial<Record<AgentRoundGroup, { total: number; rows: AgentRound[] }>>;
  notices: AgentNotice[]; missing: { profile: string; reason: string }[];
  hubs: { profile: string; total: Partial<Record<AgentRoundGroup, number>>; receiver?: string }[];
};
