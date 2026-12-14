import type { EngineTransport } from '@polyforge/contract/host';
import { stationClient } from '@polyforge/execution';
import type { AihubClient } from '@polyforge/hub';
import type { WorkContext } from '@polyforge/contract/host';

export const workCalls = {
  station(this: { engine: EngineTransport }, ...args: Parameters<WorkContext<AihubClient>['station']>) {
    return stationClient(this.engine)(...args);
  },
  async versionCheck(hub, ref, now) {
    const { checkVersionTicket } = await import('@polyforge/host');
    return checkVersionTicket(hub, ref, now);
  },
  async cutoff(hub, project, milestone, now, keep) {
    const { milestoneAfterCutoff } = await import('@polyforge/host');
    return milestoneAfterCutoff(hub, project, milestone, now, keep);
  },
} satisfies Pick<WorkContext<AihubClient>, 'station' | 'versionCheck' | 'cutoff'>;
