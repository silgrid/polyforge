import type { ComponentProps } from 'react';
import type { LaneHeader } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import type { LiveRun } from './LivePanels.tsx';

/** One read of a work item's run ledger: its run, its entries and its lane header (LiveRun's read). */
type Snapshot = NonNullable<Awaited<ReturnType<ComponentProps<typeof LiveRun>['read']>>>;
type Client = { read: (hub: string, wi: string, signal: AbortSignal) => Promise<Snapshot> };

export function runClient(project: string): Client {
  return {
    async read(hub, wi, signal) {
      const query = new URLSearchParams({ hub, project });
      const data = await hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}?${query}`, { signal });
      const { run, ledger } = data as Pick<Snapshot, 'run' | 'ledger'>;
      if (!Array.isArray(ledger)) throw new Error('主机返回了无效的运行详情。');
      return { run, ledger, header: run.lane.header as LaneHeader };
    },
  };
}
