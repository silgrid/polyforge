import { childUnfinishedText, handoverText } from '@polyforge/contract';
import { errorText, failure } from '@polyforge/kernel';
import type { Harness, Session, SessionInitialOptions, SessionStore } from '../store.ts';
import type { Turns } from './turns.ts';

export function handover({ store, hostFor, sessionBusy, deliver, drop, calledOf, picksOn, moved }: Pick<Turns, 'hostFor' | 'sessionBusy' | 'drop'> & {
  store: SessionStore; deliver(input: { id: string; text: string; source: 'agent' }): Promise<unknown>; calledOf(session: Session): string;
  picksOn(harness: Harness, replaces: string): Promise<SessionInitialOptions>; moved?(from: string): void;
}) {
  return async (old: Session, text: string, harness: Harness): Promise<Session> => {
    const { requested, access, agent, public: shared, pinnedAt } = old, name = calledOf(old).replace(/\s+/gu, ' ');
    const host = hostFor(old), started = [...store.sessions.values()].filter(row => row.startedBy === old.id);
    const atWork = started.find(({ id }) => sessionBusy(id));
    const why = old.archived ? '会话已归档，不能交接。' : host.stopRefusal('交接')?.text ?? (atWork && childUnfinishedText(calledOf(atWork)));
    if (why) throw failure(409, why, { accepted: false });
    const next = await host.fork(async verify => {
      const picks = harness === old.harness ? { requested } : await picksOn(harness, old.id);
      verify();
      const session = store.create(harness, old.cwd, { ...picks, access, agent, public: shared ?? false });
      try {
        store.update(session, { title: name, pinnedAt });
        hostFor(session);
        await deliver({ id: session.id, source: 'agent', text: handoverText({ from: old.id, note: text, session: { name, history: store.historyFile(old.id) } }) });
        verify();
      } catch (error) { drop(session.id); throw error; }
      for (const row of started) store.update(row, { startedBy: session.id });
      store.update(old, { archived: true, handedTo: session.id });
      moved?.(old.id);
      return session;
    });
    await host.stopFor('归档').catch(error => process.stderr.write(`${old.id}: ${errorText(error)}\n`));
    return next;
  };
}
