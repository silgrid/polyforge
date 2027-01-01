import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  AutomationChange,
  AutomationDetailReply,
  AutomationRunOutputReply,
  AutomationsReply,
} from '@polyforge/contract';
import { connectionLost, hostJson, usePoll, useReadAgain } from '@polyforge/ui/kit/browser';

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

export function useAutomations() {
  const [reply, setReply] = useState<AutomationsReply>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(count => count + 1), []);
  const lost = useReadAgain(reload);

  usePoll(async signal => {
    try {
      const next = await readAutomations(signal);
      if (signal.aborted) return;
      setReply(next);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) lost();
      setError(errorText(caught));
    }
  }, 15_000, [revision]);

  const change = useCallback(async (input: AutomationChange) => {
    const next = await changeAutomation(input);
    setReply(next);
    setError(undefined);
    return next;
  }, []);

  return {
    automations: reply?.automations ?? [],
    drafts: reply?.drafts ?? [],
    loaded: reply !== undefined,
    error,
    change,
    reload,
  };
}

export function useAutomationDetail(id: string | undefined, refreshToken: number, fastPoll: boolean) {
  const [state, setState] = useState<{ id: string; detail?: AutomationDetailReply; error?: string; loading: boolean }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(count => count + 1), []);
  const lost = useReadAgain(reload);

  usePoll(async signal => {
    if (!id) return;
    setState(current => current?.id === id ? { ...current, loading: true } : { id, loading: true });
    try {
      const detail = await readAutomationDetail(id, signal);
      if (signal.aborted) return;
      setState({ id, detail, loading: false });
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) lost();
      setState(current => ({
        id,
        detail: current?.id === id ? current.detail : undefined,
        error: errorText(caught),
        loading: false,
      }));
    }
  }, fastPoll ? 5_000 : 15_000, [id, revision, refreshToken], Boolean(id));

  const current = id && state?.id === id ? state : undefined;
  return {
    detail: current?.detail,
    error: current?.error,
    loading: Boolean(id) && (current?.loading ?? true),
    reload,
  };
}
