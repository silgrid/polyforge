import type { ComponentType } from 'react';
import type { Agent, AgentChange, AgentsReply } from '@polyforge/contract';

export type AgentsClient = { agents(): Promise<AgentsReply>; changeAgent(input: AgentChange): Promise<AgentsReply> };

export type AgentsIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

export function useAgents(_client: AgentsClient | undefined): {
  agents: Agent[]; error?: string; change(input: AgentChange): Promise<string | undefined>;
} {
  return { agents: [], change: async () => undefined };
}

export function agentPromptDirty(): boolean {
  return false;
}
