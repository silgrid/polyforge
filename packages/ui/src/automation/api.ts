import { useCallback, useState, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  AutomationChange,
  AutomationDetailReply,
  AutomationDraft,
  AutomationRunOutputReply,
  AutomationVersions,
} from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import {
  hostJson,
  usePoll,
  usePolledRead,
  useReadAgain,
} from '@polyforge/ui/kit/browser';
import { automationDraftStore } from './draft/index.ts';
import {
  automationStore,
  changeAutomation,
  createAutomationStore,
  readAutomations,
} from './store.ts';
import type { AutomationChangeResult } from './store.ts';

export { changeAutomation, createAutomationStore, readAutomations };
export type { AutomationChangeResult };

const endpoint = '/api/automations';

let lastDrafts: readonly AutomationDraft[] | undefined;
automationStore.subscribe(() => {
  const drafts = automationStore.snapshot().reply?.drafts;
  if (drafts && drafts !== lastDrafts) {
    lastDrafts = drafts;
    automationDraftStore.dropRemoved(drafts);
  }
});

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

export function useAutomations(enabled = true) {
  const state = useSyncExternalStore(automationStore.subscribe, automationStore.snapshot);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(count => count + 1), []);
  const lost = useReadAgain(reload);

  const automations = state.reply?.automations ?? [];
  const drafts = state.reply?.drafts ?? [];
  const trialRunning = automations.some(row => row.trial?.status === 'running')
    || drafts.some(row => row.trial?.status === 'running');

  usePoll(
    async () => {
      if (!enabled) return;
      await automationStore.read(lost);
    },
    enabled ? (trialRunning ? 2_000 : 15_000) : undefined,
    [enabled, revision, trialRunning],
    enabled,
  );

  useTopic(
    enabled ? topics.library('automation') : undefined,
    () => automationStore.read(lost, true),
    [lost],
    false,
  );

  useTopic(
    enabled ? topics.automations : undefined,
    () => automationStore.read(lost, true),
    [lost],
    false,
  );

  const change = useCallback((input: AutomationChange) => automationStore.change(input), []);
  const latestDraft = useCallback(
    (id: string) => automationStore.snapshot().reply?.drafts.find(row => row.id === id),
    [],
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
