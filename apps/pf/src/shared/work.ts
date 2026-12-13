import type { EngineTransport } from '../kernel/op.ts';
import { stationClient } from '../transport/index.ts';
import type { WorkContext } from '@polyforge/workitem';

export const workCalls = {
  station(this: { engine: EngineTransport }, ...args: Parameters<WorkContext['station']>) {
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
} satisfies Pick<WorkContext, 'station' | 'versionCheck' | 'cutoff'>;
