import { topics, type Bus } from '@polyforge/events';
import { errorText } from '@polyforge/kernel';
import type { Sessions } from '@polyforge/session/host';
import type { MailCell } from './ticket-mail.ts';

export function stepCommandWatcher(
  hub: string,
  viewOf: (session: string) => { wi: string } | undefined,
  station: { sessions: Pick<Sessions, 'stepCommand' | 'reconsider'>; recheckTicket(hub: string, wi: string): void },
) {
  return (session: string, active: boolean) => {
    station.sessions.stepCommand(session, active);
    if (active) return;
    station.sessions.reconsider(session);
    const view = viewOf(session);
    if (view) station.recheckTicket(hub, view.wi);
  };
}

export function forwardSessionEvent({
  id, kind, data, bus, service, cells, viewOf, recheckTicket, log,
}: {
  id: string;
  kind: string;
  data: Record<string, unknown>;
  bus: Bus;
  service: Sessions;
  cells(): ReadonlyMap<string, MailCell>;
  viewOf(id: string): { profile: string; connection: MailCell; view: { wi: string; step: string; round: number } } | undefined;
  recheckTicket(profile: string, connection: MailCell, wi: string): void;
  log(line: string): void;
}) {
  const { butler } = service.store.sessions.get(id) ?? {};
  if (butler) {
    bus.publish(topics.run(butler.cell, butler.wi), kind, { ...data, wi: butler.wi });
    return;
  }
  const located = viewOf(id);
  for (const [profile, connection] of cells()) {
    if (located && located.profile !== profile) continue;
    const { guard, tools } = connection;
    const run = located
      ? guard.list().find(row => row.wi === located.view.wi)
      : guard.list().find(row => row.session === id);
    if (!run) continue;
    if (kind === 'step.ended') {
      void Promise.resolve(tools?.ended?.(id, String(data.cause ?? 'exit')))
        .catch(error => log(errorText(error)))
        .finally(() => recheckTicket(profile, connection, run.wi));
    } else if (located?.view.round === 0 && kind === 'step.overtime') {
      // A woken member's timeout is reported as member.failed only; the ticket topic must not see step.overtime.
      void Promise.resolve(tools?.ended?.(id, String(data.cause ?? kind)))
        .catch(error => log(errorText(error)))
        .finally(() => recheckTicket(profile, connection, run.wi));
    } else {
      bus.publish(topics.run(profile, run.wi), kind, {
        ...data,
        wi: run.wi,
        ...(located && { step: located.view.step }),
      });
      if (located?.view.round === 0 && kind === 'step.stalled') {
        void Promise.resolve(tools?.ended?.(id, String(data.cause ?? kind)))
          .catch(error => log(errorText(error)))
          .finally(() => recheckTicket(profile, connection, run.wi));
      }
    }
    break;
  }
}
