import { childUnfinishedText, handoverText, harnessLabel } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import type { Harness, Session, SessionInitialOptions, SessionStartOptions, SessionStore } from '../store.ts';
import type { Place } from './model-chain.ts';
import type { Delivery, Turns } from './turns.ts';

export function handover({ store, hostFor, sessionBusy, admit, deliver, drop, holdSession, switching, calledOf, startAgain, unfit, takingFrom, began, moved }: Pick<Turns, 'hostFor' | 'sessionBusy' | 'admit' | 'drop' | 'holdSession' | 'switching'> & {
  store: SessionStore; deliver(input: { id: string; text: string; source: 'agent' }): Promise<unknown>; calledOf(session: Session): string;
  startAgain(old: Session, harness: Harness, chosen?: Session['requested']): Promise<{ harness: Harness; start: SessionInitialOptions & Pick<Session, 'agent'>; place?: Place }>; moved?(from: string): unknown;
  began(session: Session, place?: Place): void;
  unfit(harness: Harness, session: Session): Promise<string | undefined>; takingFrom(old: Session, harness: Harness): SessionStartOptions;
}) {
  const childAtWork = (old: Session) => [...store.sessions.values()].find(({ id, startedBy }) => startedBy === old.id && sessionBusy(id));
  function refusal(old: Session): string | undefined {
    const atWork = childAtWork(old);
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
  /** The same conversation goes on in another harness with these words of its user; should that fail, it stays as it was. */
  async function change(old: Session, harness: Harness, stops: boolean, words: Omit<Delivery, 'id'>, verify: () => void): Promise<Session> {
    const host = hostFor(old), agreed = new Set(stops ? host.backgroundTasks().map(({ taskId }) => taskId) : []);
    const no = (why: string, more = {}) => failure(409, why, { accepted: false, reason: 'not-switched', ...more });
    const check = () => {
      const busy = host.stopRefusal('换 Harness'), tasks = host.backgroundTasks(), child = childAtWork(old);
      const why = old.archived ? '会话已归档，不能换 Harness。'
        : switching(old.id) ? '会话正在换，请稍后再试。'
        : child ? childUnfinishedText(calledOf(child), '换 Harness')
        : busy && busy.reason !== 'background-work' ? busy.text : undefined;
      if (why) throw no(why);
      if (tasks.some(({ taskId }) => !agreed.has(taskId)) || (busy && !stops)) {
        throw no(`换 Harness 会停掉后台任务和定时任务：${tasks.map(({ label }) => label).join('、')}`, { reason: 'background-tasks', tasks: tasks.map(({ kind, label }) => ({ kind, label })) });
      }
    };
    check();
    const cannot = await unfit(harness, old);
    if (cannot) throw no(cannot);
    verify();
    check();
    const stopped = host.backgroundTasks().map(({ label }) => label), { promise, resolve } = Promise.withResolvers<void>();
    holdSession(old.id, promise);
    let next: Session | undefined;
    try {
      await host.stopFor('停下');
      return await host.fork(async unchanged => {
        next = store.create(harness, old.cwd, takingFrom(old, harness));
        hostFor(next);
        const result = await admit({ ...words, id: next.id, source: 'user' });
        if (result.outcome !== 'accepted') throw failure(409, result.detail ?? result.reason);
        await result.turn.submitted;
        unchanged();
        store.update(next, { taking: undefined, continues: old.id, switchedBy: words.sendId,
          title: calledOf(old).replace(/\s+/gu, ' '), pinnedAt: old.pinnedAt, public: old.public ?? false });
        store.takeOver(next);
        moved?.(old.id);
        return next;
      });
    } catch (error) {
      if (next?.taking) drop(next.id);
      throw no(`${next ? `${harnessLabel(harness)} 没接上：` : ''}${error instanceof PfError ? error.detail : errorText(error)}${
        stopped.length ? `已经停掉的任务不会自己回来：${stopped.join('、')}` : ''}`);
    } finally { resolve(); }
  }
  return { run, refusal, change };
}
