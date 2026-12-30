import { memberIndex, memberMailboxPort } from '@polyforge/execution';
import { stationServices } from '../../src/services.ts';

export function wiredServices(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> {
  const station = stationServices(...args) as any;
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    const index = () => memberIndex(c.guard.list(), wi => c.guard.members(wi), wi => c.guard.ledger(wi));
    c.memberMailbox ??= memberMailboxPort({ ofSession: id => index().sessions.get(id), ofFixed: id => index().fixed.get(id),
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
