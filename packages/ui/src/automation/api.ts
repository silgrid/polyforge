import { useCallback, useState, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  AutomationChange,
  AutomationDetailReply,
  AutomationDraft,
  AutomationRunOutputReply,
  AutomationsReply,
  AutomationVersions,
} from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import {
  createLibrarySync,
  hostJson,
  usePoll,
  usePolledRead,
  useReadAgain,
} from '@polyforge/ui/kit/browser';
import { automationDraftStore } from './draft/index.ts';

const endpoint = '/api/automations';

export type AutomationChangeResult = AutomationsReply & {
  version?: string;
  newVersion?: string;
};

export function readAutomations(signal?: AbortSignal): Promise<AutomationsReply> {
  return hostJson(endpoint, { signal }) as Promise<AutomationsReply>;
}

export function changeAutomation(input: AutomationChange): Promise<AutomationsReply> {
  return hostJson(endpoint, { method: 'POST', body: input }) as Promise<AutomationsReply>;
}

export function readAutomationDetail(id: string, signal?: AbortSignal): Promise<AutomationDetailReply> {
  return hostJson(`${endpoint}/${encodeURIComponent(id)}`, { signal }) as Promise<AutomationDetailReply>;
}

export function readAutomationVersions(id: string, signal?: AbortSignal): Promise<AutomationVersions> {
  return hostJson(`${endpoint}/${encodeURIComponent(id)}/versions`, { signal }) as Promise<AutomationVersions>;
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
  const listeners = new Set<() => void>();

  function publish(next: StoreState) {
    state = next;
    if (state.reply) automationDraftStore.dropRemoved(state.reply.drafts);
    for (const listener of listeners) listener();
  }

  function withWriting(id: string | undefined, active: boolean): ReadonlySet<string> {
    if (!id) return state.writingIds;
    const next = new Set(state.writingIds);
    if (active) next.add(id);
    else next.delete(id);
    return next;
  }

  const sync = createLibrarySync<AutomationsReply>({
    read,
    versionOf: (reply, id) => (id ? reply?.automations.find(row => row.id === id)?.version : undefined),
    current: () => state.reply,
    onRead: reply => publish({ ...state, reply, error: undefined }),
    onReadError: error => publish({ ...state, error: errorText(error) }),
  });

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read(lost: () => void, signal?: AbortSignal, quiet = false): Promise<void> {
      return sync.read({ lost, signal, quiet });
    },
    async change(input: AutomationChange): Promise<AutomationChangeResult> {
      const id = 'id' in input ? input.id : undefined;
      if (id) publish({ ...state, writingIds: withWriting(id, true) });
      let outcome!: AutomationChangeResult;
      try {
        await sync.write(
          () => write(input),
          (reply, baseline) => {
            const targetId = reply.saved ?? id;
            const { version, newVersion } = baseline(reply, targetId);
            const writeRevs = id
              ? { ...state.writeRevs, [id]: (state.writeRevs[id] ?? 0) + 1 }
              : state.writeRevs;
            publish({ reply, error: undefined, writingIds: withWriting(id, false), writeRevs });
            outcome = { ...reply, ...(version && { version }), ...(newVersion && { newVersion }) };
          },
        );
        return outcome;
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

  const automations = state.reply?.automations ?? [];
  const drafts = state.reply?.drafts ?? [];
  const trialRunning = automations.some(row => row.trial?.status === 'running')
    || drafts.some(row => row.trial?.status === 'running');

  usePoll(
    async signal => {
      if (!enabled) return;
      await store.read(lost, signal);
    },
    enabled ? (trialRunning ? 2_000 : 15_000) : undefined,
    [enabled, revision, trialRunning],
    enabled,
  );

  useTopic(
    enabled ? topics.library('automation') : undefined,
    signal => store.read(lost, signal, true),
    [store, lost],
    false,
  );

  const change = useCallback((input: AutomationChange) => store.change(input), [store]);
  const latestDraft = useCallback(
    (id: string) => store.snapshot().reply?.drafts.find(row => row.id === id),
    [store],
  );

  return {
    automations,
    drafts,
    loaded: state.reply !== undefined,
    error: state.error,
    writingIds: state.writingIds,
    writeRevs: state.writeRevs,
    change,
    reload,
    latestDraft,
  };
}

export function useAutomationDetail(id: string | undefined, refreshKey: string, fastPoll: boolean) {
  const [rev, setRev] = useState({ key: refreshKey, num: 0 });
  if (rev.key !== refreshKey) setRev({ key: refreshKey, num: rev.num + 1 });
  const read = useCallback(
    async (targetId: string, signal: AbortSignal) => ({
      detail: await readAutomationDetail(targetId, signal),
      token: refreshKey,
    }),
    [refreshKey],
  );
  const polled = usePolledRead(id, read, fastPoll ? 2_000 : 15_000, rev.num);
  return {
    detail: polled.value?.detail,
    synced: polled.value?.token === refreshKey,
    error: polled.error ? errorText(polled.error) : undefined,
    loading: polled.reading,
    reload: polled.refresh,
  };
}
