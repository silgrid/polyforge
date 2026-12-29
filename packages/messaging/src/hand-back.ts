import { errorText } from '@polyforge/kernel';
import type { createMailbox, LocalAddress, Message } from './mailbox/index.ts';
import type { Progress } from './progress.ts';

export type SessionNow = {
  startedBy?: string; running: boolean; background: boolean;
  /** It waits for its user to confirm or answer something. */
  awaiting: boolean;
  /** Its starter takes no letter now. */
  away: boolean;
  /** The host is going down. */
  closed: boolean;
  /** Its harness process is gone or on its way out. */
  gone: boolean;
  /** Somebody stopped it, rather than it failing. */
  stopped: boolean;
  /** Who opened the running turn, or the last one: the id of a letter, `own` for the harness itself, nothing for the user. */
  opener?: string;
  /** What was answered since a letter came, each with the opener of its turn. */
  answers(since: string): { opener: string; text: string }[];
};
type State = { why?: string; error?: string; ended?: boolean; timer?: NodeJS.Timeout; halting?: boolean };

const stoppedWords = '被停止了，没做完。';
const afterBackgroundMs = 2_000;

/** Whether a turn works on these letters: one of them opened it, or the word to go on after an update, or the harness itself, to report work that
 *  ended. A turn the user or another letter opened does not, whatever is said in it; words put into a running turn leave it what it is. */
export const worksOn = (letters: readonly Pick<Message, 'id'>[], opener: string | undefined) =>
  opener === 'own' || opener?.startsWith('go-on:') === true || letters.some(({ id }) => id === opener);

/** The last answer; to several letters at once, the last one to each and the last one after them. */
export function said(letters: readonly Pick<Message, 'id'>[], session: Pick<SessionNow, 'answers'>): string {
  if (!letters.length) return '';
  const last = new Map<string, string>();
  for (const { opener, text } of session.answers(letters[0]!.id)) {
    if (!worksOn(letters, opener)) continue;
    const to = letters.some(({ id }) => id === opener) ? opener : 'after';
    last.delete(to);
    last.set(to, text);
  }
  const texts = [...last.values()];
  return letters.length > 1 ? texts.join('\n\n') : texts.at(-1) ?? '';
}

const report = (words: string, why?: string) => why ? `${why}${words && `\n\n停下前写到：\n\n${words}`}` : words || '做完了，没有写结论。';

/** Sees when a session stopped, and replies to the tasks of those other sessions started. The reply is keyed by the last letter it answers, so a
 *  letter is answered once. */
export function createHandBack({ mailbox, session, letters, log }: {
  mailbox(): Pick<ReturnType<typeof createMailbox>, 'local' | 'lettersIn' | 'ingest'>; session(id: string): SessionNow | undefined;
  letters(): Pick<Progress, 'failed' | 'over'>; log(line: string): void;
}) {
  const states = new Map<string, State>();
  const stateOf = (id: string) => states.get(id) ?? states.set(id, {}).get(id)!;
  const boxOf = (id: string): LocalAddress => `session:${id}`;

  const tasksOf = (id: string) => mailbox().lettersIn(boxOf(id)).filter(row => row.task && row.status === 'delivered');
  function unanswered(id: string, { startedBy }: SessionNow): Message[] {
    if (startedBy === undefined) return [];
    const answered = new Set(mailbox().lettersIn(boxOf(startedBy)).filter(row => row.from === boxOf(id)).map(row => row.replyTo));
    const tasks = tasksOf(id);
    return tasks.slice(tasks.findLastIndex(row => answered.has(row.id)) + 1);
  }

  /** Does nothing while the answer may still come: work goes on, a wait runs, or the word to go on is still to be delivered. */
  function attempt(id: string): void {
    const child = session(id);
    if (!child || child.running || child.background) return;
    const { why, timer, halting } = stateOf(id);
    if (timer || halting || mailbox().lettersIn(boxOf(id)).some(row => row.id.startsWith('go-on:') && row.status === 'pending')) return;
    letters().over(id);
    const tasks = unanswered(id, child), asked = tasks.at(-1);
    if (!asked || child.away) return;
    const text = report(said(tasks, child), why);
    mailbox().local({ kind: 'agent', address: boxOf(id) }).reply(asked.id, { text, inputId: `result:${asked.id}` })
      .catch(error => log(`hand back ${id}: ${errorText(error)}`));
  }

  /** A harness may open a turn of its own to report the background work that ended; then that turn hands back. */
  function later(id: string): void {
    const state = stateOf(id);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const child = session(id);
      if (child?.running) state.ended = true;
      else if (child && !child.closed) attempt(id);
    }, afterBackgroundMs).unref();
  }

  return {
    attempt,
    /** The host died in the middle of a turn. */
    cut(id: string): void { stateOf(id).why = '主机中途退出，没做完。'; },
    row(id: string, event: Record<string, unknown>): void {
      const child = session(id);
      if (!child) return;
      const state = stateOf(id), { type, aborted } = event, { opener } = child;
      if (type === 'agent_start' && opener === 'own') {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      if (type === 'agent_start' || (event.message as { role?: string } | undefined)?.role === 'assistant') state.error = undefined;
      if (type === 'prompt_error') state.error = String(event.errorMessage);
      if (type === 'message_end' && child.running && state.why && worksOn(unanswered(id, child), opener)) state.why = undefined;
      if (type !== 'agent_settled' && type !== 'prompt_done') return;
      const failed = state.error && !(aborted && child.stopped) ? `出错停下了：${state.error}` : aborted ? stoppedWords : undefined;
      state.error = undefined;
      if (failed) letters().failed(id, failed);
      if (failed && worksOn(unanswered(id, child), opener)) state.why = failed;
      if (state.ended) {
        state.ended = false;
        later(id);
      } else attempt(id);
    },
    backgroundEnded(id: string): void {
      const child = session(id);
      if (!child || child.closed) return;
      const state = stateOf(id);
      if (child.running) state.ended = true;
      else if (child.gone) {
        state.why = child.stopped ? stoppedWords : '出错停下了：它的进程退出了，后台任务没做完。';
        letters().failed(id, state.why);
        queueMicrotask(() => attempt(id));
      } else later(id);
    },
    /** Its starter stops it: the answer to that is the result, and stands in the letters as one already read. */
    async stop(id: string, halt: () => Promise<unknown>): Promise<{ stopped: boolean; text: string }> {
      const child = session(id)!, state = stateOf(id), stopped = child.running || child.background, tasks = unanswered(id, child), asked = tasks.at(-1);
      state.halting = true;
      try {
        if (stopped) await halt();
        const text = said(asked ? tasks : tasksOf(id).slice(-1), child);
        if (asked) {
          await mailbox().ingest({ id: `result:${asked.id}`, from: boxOf(id), to: boxOf(child.startedBy!), text: report(text, stopped ? stoppedWords : state.why),
            at: new Date().toISOString(), read: true, status: 'delivered', source: 'agent', replyTo: asked.id });
        }
        return { stopped, text };
      } finally {
        state.halting = false;
        attempt(id);
      }
    },
  };
}
