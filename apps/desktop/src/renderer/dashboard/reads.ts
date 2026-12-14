// The AIHub 大盘's reads of its host's /api/dashboard routes (apps/station/service.md「AIHub 大盘」): GET only,
// through the page's one host request (hostJson). A read polls while the page is visible and pauses while it is hidden,
// reading at once when it shows again (v2 §12).
import { useCallback, useState } from 'react';
import type { DashboardLens, DashboardStatus } from '../../../../../packages/contract/src/index.ts';
import { HostError, hostJson, usePoll } from '@polyforge/ui/kit/browser';

/**
 * Every page of the dashboard reads refreshes this often (v2 §12 dev.31): what comes from the live view — 运行态势's
 * 需要关注 and live numbers, 执行 at running, 模型与 harness — every 10 s (the host keeps one read 10 s); the other lists
 * 30 s, 执行池 30 s, a project 2 minutes.
 */
export const refreshMs = { overview: 10_000, running: 10_000, live: 10_000, active: 30_000, machines: 30_000, project: 120_000, progress: 30_000 } as const;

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
  live: (profile: string, lens: DashboardLens, project?: string) => `/api/dashboard/live?${query({ profile, project, lens })}`,
};

/** One GET of a dashboard route: its JSON object, or a HostError in the host's (or the page's) words. */
export async function readDashboard(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  return hostJson(path, { signal });
}

type ReadState<T> = { key: string; value?: T; error?: HostError; reading: boolean };

/**
 * Reads `key` (a dashboard path) with `read`, again every `everyMs` while the page is visible (usePoll); none while it
 * is hidden, one at once when it shows. The last value stays while a new read runs or fails (its error beside it).
 * `refresh`, or a new `token` (the page's 「刷新」), reads again now. `read` must be stable (a module function).
 */
export function usePolledRead<T>(key: string | undefined, read: (key: string, signal: AbortSignal) => Promise<T>, everyMs?: number,
  token = 0) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ReadState<T>>();
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  usePoll(useCallback(async (signal: AbortSignal) => {
    if (key === undefined) return;
    setState(current => current?.key === key ? { ...current, reading: true } : { key, reading: true });
    try {
      const value = await read(key, signal);
      if (!signal.aborted) setState({ key, value, reading: false });
    } catch (error) {
      if (signal.aborted) return;
      setState(current => ({ key, value: current?.key === key ? current.value : undefined,
        error: error instanceof HostError ? error : new HostError('无法读取主机数据。'), reading: false }));
    }
  }, [key, read]), everyMs, [key, revision, token]);
  const current = key !== undefined && state?.key === key ? state : undefined;
  return { value: current?.value, error: current?.error, reading: key !== undefined && (current?.reading ?? true), refresh };
}
