import { errorText, type LaneHeader } from '@polyforge/contract';
import { HostError, hostJson } from '@polyforge/ui/kit/browser';
import type { RunSnapshot } from './RunView.tsx';

export async function readRun(project: string, hub: string, wi: string, signal?: AbortSignal): Promise<RunSnapshot | undefined> {
  try {
    const { run, ledger, members, about } = await hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}?${new URLSearchParams({ hub, project })}`, { signal }) as
      Pick<RunSnapshot, 'run' | 'ledger' | 'members' | 'about'>;
    return { run, ledger, members, about, header: run.lane.header as LaneHeader };
  } catch (error) {
    if (error instanceof HostError && errorText(error).startsWith('Run not open')) return undefined;
    throw error;
  }
}
