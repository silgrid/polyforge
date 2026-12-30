import { childUnfinishedText, handoverText } from '@polyforge/contract';
import { errorText, failure } from '@polyforge/kernel';
import type { Harness, Session, SessionInitialOptions, SessionStore } from '../store.ts';
import type { Place } from './model-chain.ts';
import type { Turns } from './turns.ts';

export function handover({ store, hostFor, sessionBusy, deliver, drop, calledOf, startAgain, began, moved }: Pick<Turns, 'hostFor' | 'sessionBusy' | 'drop'> & {
  store: SessionStore; deliver(input: { id: string; text: string; source: 'agent' }): Promise<unknown>; calledOf(session: Session): string;
  startAgain(old: Session, harness: Harness, chosen?: Session['requested']): Promise<{ harness: Harness; start: SessionInitialOptions & Pick<Session, 'agent'>; place?: Place }>; moved?(from: string): unknown;
  began(session: Session, place?: Place): void;
}) {
  function refusal(old: Session): string | undefined {
    const atWork = [...store.sessions.values()].find(({ id, startedBy }) => startedBy === old.id && sessionBusy(id));
    return old.archived ? '会话已归档，不能交接。' : hostFor(old).stopRefusal('交接')?.text ?? (atWork && childUnfinishedText(calledOf(atWork)));
  }
  /** `chosen`: another model goes on with what the old one was doing; else that is the note. */
  async function run(old: Session, text: string, harness: Harness, chosen?: Session['requested']): Promise<Session> {
    const { access, public: shared, pinnedAt } = old, name = calledOf(old).replace(/\s+/gu, ' ');
    const host = hostFor(old), started = [...store.sessions.values()].filter(row => row.startedBy === old.id);
    const why = refusal(old);
    if (why) throw failure(409, why, { accepted: false });
    const letter = handoverText({ from: old.id, note: text, session: { name, history: store.historyFile(old.id) } });
    const next = await host.fork(async verify => {
      const { harness: on, start, place } = await startAgain(old, harness, chosen);
      verify();
      const session = store.create(on, old.cwd, { ...start, access, public: shared ?? false });
      try {
        store.update(session, { title: name, pinnedAt, doing: chosen ? old.doing : letter, asked: store.lastAsked(old) });
        began(session, place);
        await deliver({ id: session.id, source: 'agent', text: letter });
        verify();
      } catch (error) { drop(session.id); throw error; }
      for (const row of started) store.update(row, { startedBy: session.id });
      store.update(old, { archived: true, handedTo: session.id });
      moved?.(old.id);
      return session;
    });
    await host.stopFor('归档').catch(error => process.stderr.write(`${old.id}: ${errorText(error)}\n`));
    return next;
  }
  return { run, refusal };
}
