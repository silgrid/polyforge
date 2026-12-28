import { createElement, useEffect, useState, type ReactNode } from 'react';
import { workspaceIndex } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import type { ScopeWorkspaces } from '@polyforge/ui/kit/components';
import { PageStateContext, useClientState } from '@polyforge/ui/kit/state';
import { useWorkspaceRead } from '@polyforge/ui/workspace';

const transport = { call: async () => workspaceIndex(await hostJson('/api/workspaces')) } as unknown as Transport;

export function useFixtureWorkspaces(connected = true): ScopeWorkspaces & { changed: () => void } {
  const { state, revision, load } = useWorkspaceRead(transport, connected ? 'fixture' : undefined);
  return { index: state?.index, error: state?.error, revision, reload: () => void load('fixture'), changed: () => void load('fixture', true) };
}

export function FixturePageState({ children }: { children: ReactNode }) {
  const [state, store] = useClientState();
  const [settled, setSettled] = useState(false);
  useEffect(() => { void store.load().finally(() => setSettled(true)); }, [store]);
  return createElement(PageStateContext.Provider, { value: { state, store, settled } }, children);
}
