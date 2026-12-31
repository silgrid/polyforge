import type { DashboardGap, DashboardIssue } from '../dashboard.ts';
import type { AgentEntry } from './gen/api.ts';

export type LocalAgent = {
  address: string; role: 'session' | 'step' | 'butler'; session?: string; name: string; title?: string;
  workItem?: string;
  projects: string[];
  startedBy?: string;
  lastMessageAt?: number;
};

export type AihubAgents = { agents: AgentEntry[]; next_cursor?: string; me?: string; profile?: string; missing?: string[] };

export type DashboardAgents = DashboardGap & {
  profile: string; readAt: string; issue?: DashboardIssue;
  me?: string; agents: AgentEntry[]; capped?: true;
};
