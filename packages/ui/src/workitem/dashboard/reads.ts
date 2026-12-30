import { useCallback, useState } from 'react';
import type { DashboardLens, DashboardStatus } from '@polyforge/contract';
import { connectionLost, HostError, hostJson, usePoll, useReadAgain } from '@polyforge/ui/kit/browser';

export const refreshMs = { overview: 10_000, running: 10_000, live: 10_000, active: 30_000, machines: 30_000, agents: 60_000, project: 120_000, progress: 30_000 } as const;

const query = (values: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(values).filter((entry): entry is [string, string] => Boolean(entry[1]))).toString();

export const dashboardPaths = {
  overview: (profile: string, lens: DashboardLens, project?: string) => `/api/dashboard?${query({ profile, project, lens })}`,
  active: (profile: string, status: DashboardStatus, lens: DashboardLens, { project, bundle, cursor }: { project?: string; bundle?: string; cursor?: string }) =>
    `/api/dashboard/active?${query({ profile, status, project, bundle, lens, cursor })}`,
  item: (profile: string, wi: string) => `/api/dashboard/item?${query({ profile, wi })}`,
  progress: (profile: string, wi: string) => `/api/dashboard/progress?${query({ profile, wi })}`,
  project: (profile: string, project: string) => `/api/dashboard/project?${query({ profile, project })}`,
  machines: (profile: string) => `/api/dashboard/machines?${query({ profile })}`,
  agents: (profile: string) => `/api/dashboard/agents?${query({ profile })}`,
  live: (profile: string, lens: DashboardLens, project?: string) => `/api/dashboard/live?${query({ profile, project, lens })}`,
};

export async function readDashboard(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  return hostJson(path, { signal });
}

export async function removeMachine(profile: string, machine: string) {
  try {
    await hostJson('/api/settings/users', { method: 'POST', body: { action: 'machine-remove', profile, machine } });
  } catch (error) {
    throw error instanceof HostError && typeof error.body.error === 'string' ? error.reworded(error.body.error) : error;
  }
}

type ReadState<T> = { key: string; value?: T; error?: HostError; reading: boolean };

export function usePolledRead<T>(key: string | undefined, read: (key: string, signal: AbortSignal) => Promise<T>, everyMs?: number,
  token = 0) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ReadState<T>>();
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const lost = useReadAgain(refresh);
  usePoll(useCallback(async (signal: AbortSignal) => {
    if (key === undefined) return;
    setState(current => current?.key === key ? { ...current, reading: true } : { key, reading: true });
    try {
      const value = await read(key, signal);
      if (!signal.aborted) setState({ key, value, reading: false });
    } catch (error) {
      if (signal.aborted) return;
      if (everyMs === undefined && connectionLost(error)) { lost(); return; }
      setState(current => ({ key, value: current?.key === key ? current.value : undefined,
        error: error instanceof HostError ? error : new HostError('无法读取主机数据。'), reading: false }));
    }
  }, [key, read, everyMs, lost]), everyMs, [key, revision, token]);
  const current = key !== undefined && state?.key === key ? state : undefined;
  return { value: current?.value, error: current?.error, reading: key !== undefined && (current?.reading ?? true), refresh };
}
