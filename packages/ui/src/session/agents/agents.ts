import type { ComponentType } from 'react';
import type { Agent, AgentChange, AgentDraft, AgentListeners, AgentsReply, AgentTimers, AgentVersions } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { createDraftStore, hostJson, useDraftStore } from '@polyforge/ui/kit/browser';
import type { LibraryTag } from '@polyforge/ui/kit/browser';
import { agentTexts } from './drafts.ts';

export type AgentsClient = { agents(): Promise<AgentsReply>; changeAgent(input: AgentChange): Promise<AgentsReply> };

export type AgentsIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

type Read = { agents: Agent[]; drafts: AgentDraft[] } & Partial<Pick<AgentsReply, 'handover' | 'timers' | 'listeners'>>;
export type ChangeAgent = (input: AgentChange) => Promise<{ saved?: string; version?: string; newVersion?: string } | undefined>;
const none: Read = { agents: [], drafts: [] };
const unread = { reply: none };

export const readVersions = (id: string, signal?: AbortSignal) =>
  hostJson(`/api/settings/agents/${encodeURIComponent(id)}/versions`, { signal }) as Promise<AgentVersions>;

export function agentHasTimers(timers: Record<string, AgentTimers> | undefined, id: string): boolean {
  return Boolean(timers?.[id]?.on && timers[id]!.timers.length > 0);
}

export function agentHasListeners(listeners: Record<string, AgentListeners> | undefined, id: string): boolean {
  return Boolean(listeners?.[id]?.on && listeners[id]!.listeners.length > 0);
}

export function agentTypeTags(
  agent: Pick<Agent, 'onDuty' | 'callable'>,
  hasTimers = false,
  hasListeners = false,
): LibraryTag[] {
  const tags: LibraryTag[] = [];
  if (agent.onDuty) tags.push({ label: '值守', tone: 'blue' });
  if (hasTimers) tags.push({ label: '定时' });
  if (hasListeners) tags.push({ label: '监听' });
  if (agent.callable) tags.push({ label: 'AI 可派' });
  return tags;
}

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
  error?: string;
  change: ChangeAgent;
  reload(): void;
  refresh(): void;
  latestDraft: (id: string) => AgentDraft | undefined;
} {
  const { reply, ...rest } = useDraftStore(client && storeOf(client), unread, topics.library('agent'));
  return { ...reply, ...rest };
}
