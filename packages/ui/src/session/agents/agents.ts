import type { ComponentType } from 'react';
import type { Agent, AgentChange, AgentDraft, AgentsReply, AgentVersions } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { createDraftStore, useDraftStore } from '../versions/draft-store.ts';
import { agentTexts } from './drafts.ts';

export type AgentsClient = { agents(): Promise<AgentsReply>; changeAgent(input: AgentChange): Promise<AgentsReply> };

export type AgentsIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

type Read = { agents: Agent[]; drafts: AgentDraft[] } & Partial<Pick<AgentsReply, 'handover'>>;
export type ChangeAgent = (input: AgentChange) => Promise<{ saved?: string; version?: string; newVersion?: string } | undefined>;
const none: Read = { agents: [], drafts: [] };
const unread = { reply: none };

export const readVersions = (id: string, signal: AbortSignal) =>
  hostJson(`/api/settings/agents/${encodeURIComponent(id)}/versions`, { signal }) as Promise<AgentVersions>;

const createStore = (client: AgentsClient) => createDraftStore<Read, AgentChange>({
  none,
  read: () => client.agents(),
  change: input => client.changeAgent(input),
  rows: ({ agents }) => agents,
  shown: ({ drafts }) => agentTexts.dropReplaced(drafts),
});

const stores = new WeakMap<AgentsClient, ReturnType<typeof createStore>>();

function storeOf(client: AgentsClient) {
  const store = stores.get(client) ?? createStore(client);
  stores.set(client, store);
  return store;
}

export function useAgents(client: AgentsClient | undefined): Read & {
  error?: string; change: ChangeAgent; reload(): void; latestDraft: (id: string) => AgentDraft | undefined;
} {
  const { reply, snapshot, ...rest } = useDraftStore(client && storeOf(client), unread);
  const latestDraft = (id: string) => snapshot()?.drafts.find(row => row.id === id);
  return { ...reply, ...rest, latestDraft };
}
