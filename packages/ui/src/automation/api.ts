import { useCallback, useState, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  AutomationChange,
  AutomationDetailReply,
  AutomationRunOutputReply,
  AutomationsReply,
} from '@polyforge/contract';
import { connectionLost, hostJson, usePoll, usePolledRead, useReadAgain } from '@polyforge/ui/kit/browser';

const endpoint = '/api/automations';

export function readAutomations(signal?: AbortSignal): Promise<AutomationsReply> {
  return hostJson(endpoint, { signal }) as Promise<AutomationsReply>;
}

export function changeAutomation(input: AutomationChange): Promise<AutomationsReply> {
  return hostJson(endpoint, { method: 'POST', body: input }) as Promise<AutomationsReply>;
}

export function readAutomationDetail(id: string, signal?: AbortSignal): Promise<AutomationDetailReply> {
  return hostJson(`${endpoint}/${encodeURIComponent(id)}`, { signal }) as Promise<AutomationDetailReply>;
}

export function readAutomationRunOutput(id: string, runId: string, signal?: AbortSignal): Promise<AutomationRunOutputReply> {
  return hostJson(
    `${endpoint}/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
    { signal },
  ) as Promise<AutomationRunOutputReply>;
}

type StoreState = {
  reply?: AutomationsReply;
  error?: string;
  writingIds: ReadonlySet<string>;
  writeRevs: Readonly<Record<string, number>>;
};

export function createAutomationStore(
  read: (signal?: AbortSignal) => Promise<AutomationsReply> = readAutomations,
  write: (input: AutomationChange) => Promise<AutomationsReply> = changeAutomation,
) {
  let state: StoreState = { writingIds: new Set(), writeRevs: {} };
  let turn = 0;
  const listeners = new Set<() => void>();

  function publish(next: StoreState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function withWriting(id: string | undefined, active: boolean): ReadonlySet<string> {
    if (!id) return state.writingIds;
    const next = new Set(state.writingIds);
    if (active) next.add(id);
    else next.delete(id);
    return next;
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async read(lost: () => void, signal?: AbortSignal): Promise<void> {
      const mine = ++turn;
      try {
        const reply = await read(signal);
        if (signal?.aborted || turn !== mine) return;
        publish({ ...state, reply, error: undefined });
      } catch (caught) {
        if (signal?.aborted || turn !== mine) return;
        if (connectionLost(caught)) lost();
        publish({ ...state, error: errorText(caught) });
      }
    },
    async change(input: AutomationChange): Promise<AutomationsReply> {
      const id = 'id' in input ? input.id : undefined;
      turn += 1;
      if (id) publish({ ...state, writingIds: withWriting(id, true) });
      try {
        const reply = await write(input);
        turn += 1;
        const writeRevs = id
          ? { ...state.writeRevs, [id]: (state.writeRevs[id] ?? 0) + 1 }
          : state.writeRevs;
        publish({ reply, error: undefined, writingIds: withWriting(id, false), writeRevs });
        return reply;
      } catch (caught) {
        if (id) publish({ ...state, writingIds: withWriting(id, false) });
        throw caught;
      }
    },
  };
}

export function useAutomations(enabled = true) {
  const [store] = useState(() => createAutomationStore());
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(count => count + 1), []);
  const lost = useReadAgain(reload);

  usePoll(
    async signal => {
      if (!enabled) return;
      await store.read(lost, signal);
    },
    enabled ? 15_000 : undefined,
    [enabled, revision],
    enabled,
  );

  const change = useCallback((input: AutomationChange) => store.change(input), [store]);

  return {
    automations: state.reply?.automations ?? [],
    drafts: state.reply?.drafts ?? [],
    loaded: state.reply !== undefined,
    error: state.error,
    writingIds: state.writingIds,
    writeRevs: state.writeRevs,
    change,
    reload,
  };
}

export function useAutomationDetail(id: string | undefined, refreshToken: number, fastPoll: boolean) {
  const read = useCallback(
    async (targetId: string, signal: AbortSignal) => ({
      detail: await readAutomationDetail(targetId, signal),
      token: refreshToken,
    }),
    [refreshToken],
  );
  const polled = usePolledRead(id, read, fastPoll ? 5_000 : 15_000, refreshToken);
  return {
    detail: polled.value?.detail,
    synced: polled.value?.token === refreshToken,
    error: polled.error ? errorText(polled.error) : undefined,
    loading: polled.reading,
    reload: polled.refresh,
  };
}
