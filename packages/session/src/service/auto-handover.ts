import type { Session as Row } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import type { HandoverSettings } from '@polyforge/settings/host';
import { isInternalSession } from '../internal-session.ts';
import { exitedEarly, notStarted } from '../host.ts';
import type { Session, SessionStore } from '../store.ts';
import type { TranscriptSizes } from '../transcript-size.ts';
import type { handover } from './handover.ts';
import type { Turns } from './turns.ts';

const quietMs = 3_000;
const megabyte = 1024 * 1024;
const plain: Record<string, string> = {
  [notStarted]: '会话进程没起来',
  [exitedEarly]: '写说明时进程退出了',
  output_truncated: '写说明时输出到上限被截断，可以再交接一次',
};

export function autoHandover({ store, sizes, settings, handOver, hostFor, hostOf, holdSession, writeNote, onFork }: Pick<Turns, 'hostFor' | 'hostOf' | 'holdSession' | 'writeNote'> & {
  store: SessionStore; sizes: TranscriptSizes; settings(): (session: Session) => HandoverSettings & { duty: boolean }; handOver: ReturnType<typeof handover>; onFork?(fork: Promise<Session>): void;
}) {
  const waits = new Map<string, NodeJS.Timeout>(), asked = new Set<string>();
  /** Sessions whose last round ended well in the process they still have, why a handover came to nothing, and a note no new session took. */
  const well = new Set<string>(), failed = new Map<string, string>(), notes = new Map<string, string>();
  const running = new Map<string, { step: 'writing' | 'moving'; since: number }>();
  const handsOver = (session: Session) => !session.kind && !session.dispatch && !session.startedBy && !session.archived && !isInternalSession(session);
  const hasTimers = ({ id }: Session) => hostOf(id)?.backgroundTasks().some(({ kind }) => kind === 'cron');
  const byItself = (session: Session, { auto, since, duty } = settings()(session)) => auto && well.has(session.id) && hostOf(session.id)?.gone === false && (duty || (session.shortSince === since && !hasTimers(session)));

  /** `undefined`: its messages are not counted yet. */
  function tooLong(session: Session, { messages, megabytes } = settings()(session)): NonNullable<Row['handover']>['over'] | false {
    const said = store.tally(session)?.messages, size = (sizes.of(session, store.lastMessageAt(session)) ?? 0) / megabyte;
    if (said === undefined) return undefined;
    return messages && said >= messages ? { messages } : megabytes && size >= megabytes ? { megabytes } : false;
  }

  const states = (settingsOf = settings()) => (session: Session): Row['handover'] => {
    if (!handsOver(session)) return undefined;
    const { id } = session, now = settingsOf(session), run = running.get(id), byUser = asked.has(id), why = failed.get(id);
    const over = tooLong(session, now), row = over ? { over } : {};
    if (run || byUser || (over && byItself(session, now))) {
      return { ...row, step: 'waiting', ...run, ...(byUser && { byUser }) };
    }
    return why !== undefined ? { ...row, failed: why } : over ? row : undefined;
  };

  async function attempt(id: string): Promise<void> {
    const session = store.sessions.get(id);
    if (!session || !handsOver(session)) return;
    if (!asked.has(id)) {
      await sizes.read(session, store.lastMessageAt(session));
      const long = tooLong(session), { since } = settings()(session);
      if (long === undefined) return;
      if (!long && session.shortSince !== since) store.update(session, { shortSince: since });
      if (!long || !byItself(session)) return;
    }
    if (running.has(id) || !hostFor(session).openingAvailable() || handOver.refusal(session)) return;
    const work = write(session);
    holdSession(id, work);
    await work;
  }

  async function write(session: Session): Promise<void> {
    const { id } = session, run: { step: 'writing' | 'moving'; since: number } = { step: 'writing', since: Date.now() };
    running.set(id, run);
    try {
      const note = notes.get(id) ?? await writeNote(id);
      if (!asked.has(id) && !byItself(session)) return;
      if (!note) throw new Error('什么都没写');
      notes.set(id, note);
      store.update(session, { shortSince: undefined });
      run.step = 'moving';
      const next = handOver.run(session, note, session.harness);
      onFork?.(next);
      await next;
    } catch (error) {
      const reason = error instanceof PfError ? error.detail : errorText(error);
      if (!store.sessions.has(id) || hostOf(id)?.closed) return;
      well.delete(id);
      if (reason !== 'aborted') failed.set(id, plain[reason] ?? reason.replace(/[。.]+$/u, ''));
      store.update(session, { shortSince: undefined });
    } finally {
      running.delete(id);
      asked.delete(id);
    }
  }

  const go = (id: string) => void attempt(id).catch(error => process.stderr.write(`${id}: ${errorText(error)}\n`));

  /** Something of a session came to its end; `good`: a round, and how. The wait lets its letters, what its page holds, and the count of its messages come first. */
  function quiet(id: string, good?: boolean): void {
    const session = store.sessions.get(id);
    if (!session) return;
    if (session.startedBy) return quiet(session.startedBy);
    if (!handsOver(session)) return;
    if (good !== undefined) notes.delete(id);
    if (good) well.add(id); else if (good === false || hostOf(id)?.gone !== false) well.delete(id);
    tooLong(session);
    clearTimeout(waits.get(id));
    waits.set(id, setTimeout(() => { waits.delete(id); go(id); }, quietMs).unref());
  }

  function start(session: Session): void {
    if (!handsOver(session)) throw failure(400, '此会话不能交接。', { accepted: false });
    asked.add(session.id);
    failed.delete(session.id);
    go(session.id);
  }

  function follow(from: string, to: string): void {
    if (!asked.delete(from)) return;
    asked.add(to);
    go(to);
  }

  /** The host does not begin again by itself until the lines change. */
  async function cancel(session: Session): Promise<void> {
    const run = running.get(session.id);
    if (run?.step === 'moving') throw failure(409, '正在换到新会话，不能取消了。', { accepted: false });
    asked.delete(session.id);
    well.delete(session.id);
    store.update(session, { shortSince: undefined });
    if (run) await hostOf(session.id)?.abort();
  }

  /** With a note the user wrote. */
  async function own(session: Session, text: string, harness: Session['harness']): Promise<Session> {
    const next = await handOver.run(session, text, harness);
    failed.delete(session.id);
    return next;
  }
  return { quiet, states, start, cancel, own,
    idle(id: string) { if (asked.has(id)) go(id); else if (well.has(id)) quiet(id); },
    forget: (id: string) => { asked.delete(id); }, follow, goOn: (session: Session) => { if (!tooLong(session)) failed.delete(session.id); }, due: (session: Session) => settings()(session).auto && Boolean(tooLong(session)) };
}
