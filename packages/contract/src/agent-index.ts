export type AgentRoundState = 'pending' | 'waiting' | 'working' | 'answered' | 'undelivered' | 'done' | 'drafted' | 'unwritten' | 'sent';

export type AgentParty = {
  mine: boolean; person?: string;
  chat?: string;
  agent?: 'session' | 'butler';
  name?: string;
  wi?: string; workItem?: string;
  host?: string;
  session?: string;
};

export type AgentRound = {
  id: string; profile?: string; draft?: true; title: string; from: AgentParty; to: AgentParty; state: AgentRoundState;
  gone?: string; lastId: string; lastAt: string;
};
export type AgentRoundLetter = { id: string; at?: string; text: string; from: AgentParty; undelivered?: true };

export const agentRoundGroups = ['pending', 'away', 'local', 'done'] as const;
export type AgentRoundGroup = typeof agentRoundGroups[number];

export type AgentNotice = { id: string; at: string; text: string; read: boolean; wi?: string; slug?: string; reason?: string; session?: string };

export type AgentIndex = {
  groups: Partial<Record<AgentRoundGroup, { total: number; rows: AgentRound[] }>>;
  notices: AgentNotice[]; missing: { profile: string; reason: string }[];
  hubs: { profile: string; total: Partial<Record<AgentRoundGroup, number>> }[];
};
