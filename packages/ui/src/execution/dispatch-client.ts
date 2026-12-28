import { jobDispatchResult } from '@polyforge/contract';
import type { JobDispatchChange, JobDispatchResult, JobDispatchView } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';

export type DispatchClient = {
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};

const route = '/api/polyforge/override';

/** `workspace` is the scope the workstation checks the Cell against. */
export function dispatchClient(wi: string, profile: string, workspace?: string): DispatchClient {
  const query = { wi, profile, ...(workspace ? { workspace } : {}) };
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async view(signal) {
      return (await hostJson(`${route}?${new URLSearchParams(query)}`, { signal })).view as JobDispatchView;
    },
    async save(step, change) {
      const result = jobDispatchResult(await hostJson(route, { method: 'POST', body: { ...query, step, ...change } }));
      if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
      return result;
    },
  };
}
