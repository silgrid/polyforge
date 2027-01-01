import { taskFailed, taskHostExited, taskResultItem, taskStopped, taskTruncated, taskUndelivered } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { createMailbox, LocalAddress, Message } from './mailbox/index.ts';
import type { Progress } from './progress.ts';

export type SessionNow = {
  running: boolean;
  /** The ids of its background tasks. */
  background: string[];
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
  /** What was answered since a letter came, each with the opener of its turn. `aside`: somebody had put a word in by then. */
  answers(since: string): { opener: string; text: string; aside?: true; truncated?: true }[];
};
/** `why`: what cut a task off, by the id of its letter. */
type State = { why: Map<string, string>; error?: string; resetsAt?: number; ended?: boolean; timer?: NodeJS.Timeout; halts: number };

const afterBackgroundMs = 2_000;

/** Whether a turn works on these letters: one of them opened it, or the word to go on after an update, or the harness itself, to report work that
 *  ended. A turn the user or another letter opened does not, whatever is said in it; words put into a running turn leave it what it is. */
export const worksOn = (letters: readonly Pick<Message, 'id'>[], opener: string | undefined) =>
  opener === 'own' || opener?.startsWith('go-on:') === true || letters.some(({ id }) => id === opener);

function outcomes(letters: readonly Pick<Message, 'id'>[], session: Pick<SessionNow, 'answers'>) {
  const last = letters.map((): { own?: string; after?: string; truncated?: true } => ({}));
  let at = 0;
  for (const { opener, text, truncated } of letters.length ? session.answers(letters[0]!.id) : []) {
    const letter = letters.findIndex(({ id }) => id === opener);
    if (letter >= 0) {
      at = letter;
      if (truncated) last[at]!.truncated = true;
      else if (text) {
        last[at]!.own = text;
        last[at]!.truncated = undefined;
      }
    } else if (worksOn(letters, opener)) {
      if (truncated) last[at]!.truncated = true;
      else if (text) {
        last[at]!.after = text;
        last[at]!.truncated = undefined;
      }
    }
  }
  return last.map(({ own, after, truncated }) => ({
    text: letters.length > 1 ? [own, after].filter(Boolean).join('\n\n') : after ?? own ?? '',
    truncated,
  }));
}

/** The last answer; to several letters at once, the last one to each and the last one of the turns that went on after it. */
export function said(letters: readonly Pick<Message, 'id'>[], session: Pick<SessionNow, 'answers'>): string[] {
  return outcomes(letters, session).map(({ text }) => text);
}

const report = (words: string, why?: string) => why ? `${why}${words && `\n\n停下前写到：\n\n${words}`}` : words || '做完了，没有写结论。';

/** Sees when a session stopped, and replies to the tasks of those other sessions started. The reply is keyed by the last letter it answers, so a
 *  letter is answered once. */
export function createHandBack({ mailbox, session, letters, log, takesOver }: {
  mailbox(): Pick<ReturnType<typeof createMailbox>,
    'local' | 'lettersIn' | 'repliedBy' | 'halt' | 'goOn' | 'flush' | 'passOn' | 'taken' | 'takeBack' | 'unsent' | 'letter'>;
  session(id: string): SessionNow | undefined;
  letters(): Pick<Progress, 'failed' | 'over'>; log(line: string): void;
  /** Whether the next model of its agent takes over from a session that failed; none does while it is `stopping`. */
  takesOver(id: string, fault: { error: string; resetsAt?: number }, stopping: boolean): boolean;
}) {
  const states = new Map<string, State>();
  const stateOf = (id: string) => states.get(id) ?? states.set(id, { why: new Map(), halts: 0 }).get(id)!;
  const boxOf = (id: string): LocalAddress => `session:${id}`;

  const tasksOf = (id: string) => mailbox().lettersIn(boxOf(id)).filter(row => row.task && row.status === 'delivered');
  const after = (id: string, tasks: Message[]) => tasks.slice(tasks.findLastIndex(row => mailbox().repliedBy(boxOf(id), row.id)) + 1);
  const unanswered = (id: string) => after(id, tasksOf(id));
  const open = (id: string) => after(id, mailbox().lettersIn(boxOf(id)).filter(row => row.task && row.status !== 'failed'));
  function cutOff(id: string, why: string): void {
    const task = unanswered(id).at(-1);
    if (task) stateOf(id).why.set(task.id, why);
  }

  function result(tasks: Message[], child: SessionNow, why: State['why']): string {
    const rows = outcomes(tasks, child);
    const reason = (at: number) => why.get(tasks[at]!.id) ?? (rows[at]!.truncated ? taskTruncated : undefined);
    if (tasks.length === 1) return report(rows[0]!.text, reason(0));
    if (!tasks.some((_, at) => reason(at) !== undefined)) return report(rows.map(({ text }) => text).filter(Boolean).join('\n\n'));
    return tasks.map((_, at) => taskResultItem(at + 1, report(rows[at]!.text, reason(at)))).join('\n\n');
  }

  const forMateOf = (tasks: readonly Message[]) => tasks.some(task => task.forMate) ? true as const : undefined;
  async function reply(id: string, { id: asked }: Message, text: string, read?: true, forMate?: true) {
    const result = await mailbox().local({ kind: 'agent', address: boxOf(id) }).reply(asked, {
      text, inputId: `result:${asked}`, ...(read && { read }), ...(forMate && { forMate }),
    });
    if (result.state === 'failed') {
      const letter = mailbox().letter(result.id)!;
      mailbox().unsent({ id: result.id, from: boxOf(id), to: letter.to, at: letter.at, text: letter.text,
        ...(letter.toName && { toName: letter.toName }) }, result.reason!);
    }
    return result;
  }

  async function settle(id: string, words: string, read?: true): Promise<number | undefined> {
    const child = session(id), tasks = open(id).filter(({ source }) => source === 'step');
    if (!child || !tasks.length) return undefined;
    const waiting = tasks.filter(({ status }) => status === 'pending');
    for (const task of waiting) mailbox().takeBack(boxOf(id), task.id);
    const { why } = stateOf(id);
    const cut = (task: Message) => why.get(task.id)?.replace(taskStopped, words) ?? words;
    await reply(id, tasks.at(-1)!, result(tasks, child, new Map(tasks.map(task => [task.id, cut(task)]))), read, forMateOf(tasks));
    return waiting.length;
  }

  async function halted<T>(id: string, run: (state: State) => Promise<T>): Promise<T> {
    const state = stateOf(id);
    state.halts += 1;
    try { return await run(state); } finally {
      state.halts -= 1;
      await attempt(id);
      void mailbox().flush(boxOf(id));
    }
  }

  /** Does nothing while the answer may still come: work goes on, a wait runs, or the word to go on is still to be delivered. */
  async function attempt(id: string): Promise<void> {
    const child = session(id);
    if (!child || child.running) return;
    const { why, timer, halts } = stateOf(id);
    if (timer || halts > 0 || mailbox().lettersIn(boxOf(id)).some(row => row.id.startsWith('go-on:') && row.status === 'pending')) return;
    letters().over(id);
    if (child.background.length) return;
    const tasks = unanswered(id), asked = tasks.at(-1);
    if (!asked || child.away) return;
    await reply(id, asked, result(tasks, child, why), undefined, forMateOf(tasks)).catch(error => log(`hand back ${id}: ${errorText(error)}`));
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
    attempt, open: (id: string) => open(id).map(task => task.id),
    undelivered: (id: string, message: Message, why: string) => reply(id, message, taskUndelivered(why), undefined, message.forMate),
    passOn(id: string, to: string, more: string): void { for (const task of unanswered(id)) mailbox().passOn(task, boxOf(to), more); },
    /** No model is left: the tasks go back before the session takes another letter. */
    async noModelLeft(id: string, why: string): Promise<void> {
      const child = session(id)!, tasks = unanswered(id), asked = tasks.at(-1);
      letters().failed(id, why);
      letters().over(id);
      cutOff(id, why);
      if (asked && !child.away) await reply(id, asked, result(tasks, child, stateOf(id).why), undefined, forMateOf(tasks)).catch(error => log(`hand back ${id}: ${errorText(error)}`));
    },
    /** The host died in the middle of a turn. */
    cut(id: string): void { cutOff(id, taskHostExited); },
    row(id: string, event: Record<string, unknown>): void {
      const child = session(id);
      if (!child) return;
      const state = stateOf(id), { type, aborted, truncated } = event, { opener } = child;
      if (type === 'agent_start' || (event.message as { role?: string } | undefined)?.role === 'assistant') state.error = undefined;
      if (type === 'prompt_error') Object.assign(state, { error: String(event.errorMessage), resetsAt: event.resetsAt });
      if (type === 'message_end' && child.running && state.why.size) {
        const tasks = unanswered(id);
        if (opener?.startsWith('go-on:')) state.why.clear();
        else if (tasks.length && worksOn(tasks, opener)) state.why.delete(tasks.at(-1)!.id);
      }
      if (type !== 'agent_settled' && type !== 'prompt_done') return;
      const failed = state.error && !(aborted && child.stopped) ? taskFailed(state.error)
        : aborted ? taskStopped
        : truncated ? taskTruncated : undefined;
      const { error, resetsAt } = state, open = unanswered(id), asked = mailbox().lettersIn(boxOf(id)).find(row => row.id === opener && row.task);
      state.error = undefined;
      if (failed && error && !child.stopped && (asked || (open.length > 0 && worksOn(open, opener))) && takesOver(id, { error, resetsAt }, state.halts > 0)) {
        if (asked) mailbox().taken(boxOf(id), asked.id);
        return;
      }
      if (failed) letters().failed(id, failed);
      if (failed && worksOn(unanswered(id), opener)) cutOff(id, failed);
      if (state.ended) {
        state.ended = false;
        later(id);
      } else attempt(id);
    },
    backgroundEnded(id: string): void {
      const child = session(id);
      if (!child || child.closed) return;
      if (child.running) stateOf(id).ended = true;
      else if (child.gone) {
        const why = child.stopped ? taskStopped : taskFailed('它的进程退出了，后台任务没做完。');
        cutOff(id, why);
        letters().failed(id, why);
        queueMicrotask(() => attempt(id));
      } else later(id);
    },
    ends: (id: string, act: () => Promise<unknown>, words?: string) => halted(id, async () => {
      await mailbox().halt(id, act).catch(error => {
        if (words) void mailbox().goOn(id);
        throw error;
      });
      await settle(id, words ?? taskStopped).catch(error => log(`hand back ${id}: ${errorText(error)}`));
    }),
    /** Its starter stops it: the answer to that is the result, and stands in the letters as one already read. */
    stop: (id: string, halt: () => Promise<unknown>) => halted(id, async (state): Promise<{ stopped: boolean; text: string; waiting?: number }> => {
      const child = session(id)!, stopped = child.running || child.background.length > 0 || state.timer !== undefined;
      const tasks = unanswered(id), asked = tasks.at(-1);
      const waiting = await mailbox().halt(id, async () => { if (stopped) await halt(); });
      if (stopped) {
        letters().failed(id, taskStopped);
        if (asked) state.why.set(asked.id, taskStopped);
      }
      clearTimeout(state.timer);
      state.timer = undefined;
      const settled = await settle(id, taskStopped, true);
      const left = waiting - (settled ?? 0);
      if (settled === undefined && asked) await reply(id, asked, result(tasks, child, state.why), true, forMateOf(tasks));
      return { stopped, text: said(asked ? tasks : tasksOf(id).slice(-1), child).filter(Boolean).join('\n\n'), ...(left && { waiting: left }) };
    }),
  };
}
