import { memberMailboxPort } from '@polyforge/execution';
import { stationServices } from '../../src/services.ts';

/** The station's services, each Cell put in `hubs` given the projects, member mailbox and tools the engine wires itself. */
export function wiredServices(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> {
  const station = stationServices(...args) as any;
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    c.memberMailbox ??= memberMailboxPort({ runs: () => c.guard.list(), members: (wi: string) => c.guard.members(wi),
      startedStep: (wi: string, id: string) => c.guard.ledger(wi).findLast((e: any) => e.change.kind === 'step.started' && e.change.session === id)?.change.step,
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
