import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { ComponentType } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, AgentDraft, AgentsReply, AgentVersions } from '@polyforge/contract';
import { connectionLost, hostJson, useReadAgain } from '@polyforge/ui/kit/browser';
import { dropReplaced } from './drafts.ts';

export type AgentsClient = { agents(): Promise<AgentsReply>; changeAgent(input: AgentChange): Promise<AgentsReply> };

export type AgentsIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

type Read = { agents: Agent[]; drafts: AgentDraft[]; error?: string } & Partial<Pick<AgentsReply, 'handover' | 'liaison'>>;
export type ChangeAgent = (input: AgentChange) => Promise<{ saved?: string; newVersion?: string } | undefined>;
const none: Read = { agents: [], drafts: [] };

export const readVersions = (id: string, signal: AbortSignal) =>
  hostJson(`/api/settings/agents/${encodeURIComponent(id)}/versions`, { signal }) as Promise<AgentVersions>;

function createStore(client: AgentsClient) {
  let state = none;
  let turn = 0;
  const listeners = new Set<() => void>();
  const publish = (next: Read) => {
    state = next;
    dropReplaced(state.drafts);
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async read(lost: () => void) {
      const mine = ++turn;
      try {
        const next = await client.agents();
        if (turn === mine) publish(next);
      } catch (error) {
        if (connectionLost(error)) lost();
        else publish({ ...state, error: errorText(error) });
      }
    },
    async change(input: AgentChange) {
      turn++;
      const { saved, ...next } = await client.changeAgent(input);
      turn++;
      const [before, version] = [state, next].map(({ agents }) => agents.find(({ id }) => id === saved)?.version);
      publish(next);
      return { saved, ...(version !== before && { newVersion: version }) };
    },
  };
}

const stores = new WeakMap<AgentsClient, ReturnType<typeof createStore>>();

function storeOf(client: AgentsClient) {
  const store = stores.get(client) ?? createStore(client);
  stores.set(client, store);
  return store;
}

const still = () => () => {};

export function useAgents(client: AgentsClient | undefined): Read & {
  change: ChangeAgent; reload(): void;
} {
  const store = client && storeOf(client);
  const state = useSyncExternalStore(store?.subscribe ?? still, store?.snapshot ?? (() => none));
  const lost = useReadAgain(() => reload());
  const reload = useCallback(() => { void store?.read(lost); }, [store, lost]);
  useEffect(reload, [reload]);
  const change = useCallback(async (input: AgentChange) => store?.change(input), [store]);
  return { ...state, change, reload };
}
