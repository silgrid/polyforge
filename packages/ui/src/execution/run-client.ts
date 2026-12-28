import { errorText, type LaneHeader } from '@polyforge/contract';
import { HostError, hostJson } from '@polyforge/ui/kit/browser';
import type { RunSnapshot } from './RunView.tsx';

/** undefined where this host has no run of it. */
export async function readRun(project: string, hub: string, wi: string, signal: AbortSignal): Promise<RunSnapshot | undefined> {
  try {
    const { run, ledger, members } = await hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}?${new URLSearchParams({ hub, project })}`, { signal }) as
      Pick<RunSnapshot, 'run' | 'ledger' | 'members'>;
    return { run, ledger, members, header: run.lane.header as LaneHeader };
  } catch (error) {
    if (error instanceof HostError && errorText(error).startsWith('Run not open')) return undefined;
    throw error;
  }
}
