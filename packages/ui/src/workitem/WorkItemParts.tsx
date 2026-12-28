import { jobDispatchResult, jobDispatchView } from '@polyforge/contract';
import type { JobDispatchChange, JobDispatchResult, JobDispatchView } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';

export const api = '/api/polyforge';
/**
 * A refusal's own text (pf's wording included) is what the owner acts on. A write the workstation marks
 * `outcome: 'refused'` wrote nothing (writeRefused); any other failed write may have taken effect.
 */
export const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });

/** `workspace` is the scope the workstation checks the Cell against. */
export const cellQuery = (wi: string, profile: string, workspace: string | undefined) => ({ wi, profile, ...(workspace ? { workspace } : {}) });

export type DispatchClient = {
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
