import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { ComponentType } from 'react';
import { errorText } from '@polyforge/contract';
import type { Agent, AgentChange, AgentsReply } from '@polyforge/contract';
import { connectionLost, useReadAgain } from '@polyforge/ui/kit/browser';

export type AgentsClient = { agents(): Promise<AgentsReply>; changeAgent(input: AgentChange): Promise<AgentsReply> };

export type AgentsIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

type Read = { agents: Agent[]; error?: string };
const none: Read = { agents: [] };

function createStore(client: AgentsClient) {
  let state = none;
  let writes = 0;
  const listeners = new Set<() => void>();
  const publish = (next: Read) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async read(lost: () => void) {
      const before = writes;
      try {
        const { agents } = await client.agents();
        if (writes === before) publish({ agents });
      } catch (error) {
        if (connectionLost(error)) lost();
        else publish({ ...state, error: errorText(error) });
      }
    },
    async change(input: AgentChange) {
      writes++;
      try {
        const { agents, saved } = await client.changeAgent(input);
        publish({ agents });
        return saved;
      } finally { writes++; }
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

export function useAgents(client: AgentsClient | undefined): {
  agents: Agent[]; error?: string; change(input: AgentChange): Promise<string | undefined>; reload(): void;
} {
  const store = client && storeOf(client);
  const state = useSyncExternalStore(store?.subscribe ?? still, store?.snapshot ?? (() => none));
  const lost = useReadAgain(() => reload());
  const reload = useCallback(() => { void store?.read(lost); }, [store, lost]);
  useEffect(reload, [reload]);
  const change = useCallback(async (input: AgentChange) => store?.change(input), [store]);
  return { ...state, change, reload };
}
