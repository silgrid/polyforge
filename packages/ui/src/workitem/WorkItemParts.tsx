// The 工单 page's clients of the workstation's work-item API: the per-step dispatch settings' read and write
// (`pf override`). The parts the 运行态 panel shows moved to ui/execution with it; the page's own views (筛选, 列表,
// 详情, 建工单) stay in WorkItemsView.tsx.
import { jobDispatchResult, jobDispatchView } from '@polyforge/contract';
import type { JobDispatchChange, JobDispatchResult, JobDispatchView } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';

export const api = '/api/polyforge';
/**
 * One request to the workstation's work-item API: a GET, or a POST of `body`. A refusal's own text (pf's wording included)
 * is what the owner acts on. A write the workstation marks `outcome: 'refused'` wrote nothing (writeRefused); any other
 * failed write may have taken effect.
 */
export const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });

/** The Cell a work item runs in, and the workspace whose scope the workstation checks it against. */
export const cellQuery = (wi: string, profile: string, workspace: string | undefined) => ({ wi, profile, ...(workspace ? { workspace } : {}) });

/** A work item's dispatch settings, read and written through the workstation (the shape StepSettings consumes). */
export type DispatchClient = {
  /** Identity of the work item the client reads and writes. */
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};

export function dispatchClient(wi: string, profile: string, workspace: string | undefined): DispatchClient {
  const query = cellQuery(wi, profile, workspace);
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async view(signal) {
      const view = jobDispatchView(await request(`${api}/override?${new URLSearchParams(query)}`, { signal }), wi);
      if (!view) throw new Error('主机返回了无效的派发设置。');
      return view;
    },
    async save(step, change) {
      const result = jobDispatchResult(await request(`${api}/override`, { body: { ...query, step, ...change } }));
      if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
      return result;
    },
  };
}
