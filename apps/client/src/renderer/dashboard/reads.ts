// The AIHub 大盘's reads of its host's /api/dashboard routes (apps/workstation/service/README.md「AIHub 大盘」): GET only,
// through the page's one host request (hostJson). A read polls while the page is visible and pauses while it is hidden,
// reading at once when it shows again (v2 §12).
import { useCallback, useEffect, useState } from 'react';
import type { DashboardLens, DashboardStatus } from '../../../../../packages/contract/src/index.ts';
import { HostError, hostJson } from '../host-login.ts';

/** A read that failed: the host's sentence (or the page's), the HTTP status, and the host's longer words (「详情」). */
export class DashboardReadError extends Error {
  readonly status?: number;
  readonly detail?: string;

  constructor(message: string, status?: number, detail?: string) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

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

/** One GET of a dashboard route: its JSON object, or a DashboardReadError in the page's words. */
export async function readDashboard(path: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  try {
    return await hostJson(path, { signal });
  } catch (error) {
    if (signal.aborted || !(error instanceof HostError)) throw error;
    throw new DashboardReadError(error.message, error.status, error.detail);
  }
}

type ReadState<T> = { key: string; value?: T; error?: DashboardReadError; reading: boolean };

/**
 * Reads `key` (a dashboard path) with `read`, again every `everyMs` while the page is visible; none while it is hidden,
 * one at once when it shows. The last value stays while a new read runs or fails (its error beside it). `refresh`, or a
 * new `token` (the page's 「刷新」), reads again now. `read` must be stable (a module function).
 */
export function usePolledRead<T>(key: string | undefined, read: (key: string, signal: AbortSignal) => Promise<T>, everyMs?: number,
  token = 0) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ReadState<T>>();
  useEffect(() => {
    if (key === undefined) return;
    const path = key;
    const controller = new AbortController();
    let timer: number | undefined;
    let busy = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (everyMs && !document.hidden && !controller.signal.aborted) timer = window.setTimeout(run, everyMs);
    };
    async function run() {
      if (busy || controller.signal.aborted || document.hidden) return;
      busy = true;
      window.clearTimeout(timer);
      setState(current => current?.key === path ? { ...current, reading: true } : { key: path, reading: true });
      try {
        const value = await read(path, controller.signal);
        if (!controller.signal.aborted) setState({ key: path, value, reading: false });
      } catch (error) {
        if (controller.signal.aborted) return;
        const failure = error instanceof DashboardReadError ? error : new DashboardReadError('无法读取主机数据。');
        setState(current => ({ key: path, value: current?.key === path ? current.value : undefined, error: failure, reading: false }));
      } finally {
        busy = false;
        schedule();
      }
    }
    const onVisible = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void run();
    };
    document.addEventListener('visibilitychange', onVisible);
    void run();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, read, everyMs, revision, token]);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const current = key !== undefined && state?.key === key ? state : undefined;
  return { value: current?.value, error: current?.error, reading: key !== undefined && (current?.reading ?? true), refresh };
}
