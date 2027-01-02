import { sessionIDOf, type LocalAddress, type Message, type createMailbox } from '@polyforge/messaging';
import type { Sessions } from '@polyforge/session/host';
import type { Run } from '../index.ts';
import type { MailCell } from './ticket-mail.ts';

export type StayView = {
  profile: string;
  connection: MailCell;
  view: { wi: string; step: string; round: number; session: string };
};

export type StayContext = {
  viewOf(id: string): StayView | undefined;
  runOf(connection: MailCell, wi: string): Run | undefined;
  waking: ReadonlySet<string>;
  service(): Sessions;
  mailbox(): ReturnType<typeof createMailbox>;
  waitsFor(session: string): string[];
  startedBy(id: string, from: string): boolean;
  memberSessions(connection: MailCell, run: Run): string[];
  memberMail(connection: MailCell, run: Run, step?: string): { message: Message }[];
};

function unrepliedMemberMail(
  { connection, view }: StayView,
  run: Run,
  id: string,
  ctx: Pick<StayContext, 'service' | 'mailbox'>,
): boolean {
  const { agents, woken } = connection.guard.members(run.wi);
  const box = ctx.mailbox();
  const hosts = ctx.service().hosts;
  const ownFixed = agents[view.step];
  const ownBoxes: LocalAddress[] = ownFixed && ownFixed !== id
    ? [`session:${ownFixed}`, `session:${id}`]
    : [`session:${id}`];
  const replies = ownBoxes.flatMap(address => box.lettersIn(address));
  for (const [otherStep, fixed] of Object.entries(agents)) {
    if (otherStep === view.step) continue;
    const live = woken[otherStep];
    if (!live?.live || !hosts.has(live.session)) continue;
    const sent = box.lettersIn(`session:${fixed}` as LocalAddress).filter(m =>
      !m.notice && m.status !== 'failed' && m.dispatch?.session === id && m.dispatch?.round === view.round,
    );
    const waiting = sent.some(m => !replies.some(r => {
      if (r.notice || r.status === 'failed' || r.replyTo !== m.id) return false;
      const fromId = sessionIDOf(String(r.from));
      return fromId === fixed || fromId === live.session;
    }));
    if (waiting) return true;
  }
  return false;
}

export function stayRound(id: string, ctx: StayContext): boolean {
  const found = ctx.viewOf(id);
  const run = found && ctx.runOf(found.connection, found.view.wi);
  if (!found || run?.status !== 'active') return false;
  const { profile, connection, view } = found;
  const box = ctx.mailbox();
  if (view.round === 0) {
    return ctx.waking.has(`${profile}\0${run.wi}\0${view.step}`)
      || box.pending([`session:${connection.guard.members(run.wi).agents[view.step]}` as LocalAddress]).length > 0
      || ctx.waitsFor(id).length > 0
      || Boolean(connection.tools.runningCommand?.(id));
  }
  if (ctx.waitsFor(id).length > 0) return true;
  if (box.pending([`session:${id}`]).some(({ message }) => ctx.startedBy(id, String(message.from)))) return true;
  if (connection.tools.undelivered(id) || connection.tools.runningCommand?.(id)) return true;
  if ([...ctx.waking].some(key => key.startsWith(`${profile}\0${run.wi}\0`))) return true;
  const svc = ctx.service();
  const butler = connection.projects.rowFor(run.lane.project, run.wi)?.view().sessionId;
  const otherBusy = [...ctx.memberSessions(connection, run), butler].some(other => {
    if (!other || other === id) return false;
    const host = svc.hosts.get(other);
    return Boolean(
      svc.quotaUntil(other)
      || (host && (
        host.status().running || host.backgroundRunning
        || ctx.waitsFor(other).length > 0 || connection.tools.runningCommand?.(other)
      )),
    );
  });
  if (otherBusy) return true;
  if (ctx.memberMail(connection, run).length > 0) return true;
  return unrepliedMemberMail(found, run, id, ctx);
}
