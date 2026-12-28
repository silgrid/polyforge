import type { AgentEntry } from './gen/api.ts';

export type LocalAgent = {
  address: string; role: 'session' | 'step' | 'butler'; session?: string; name: string; title?: string;
  workItem?: string;
  projects: string[];
  lastMessageAt?: number;
};

export type AihubAgents = { agents: AgentEntry[]; next_cursor?: string; me?: string; profile?: string };
