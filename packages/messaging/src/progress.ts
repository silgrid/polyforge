import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentProgress, LetterStanding } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { clip, mask, write } from '@polyforge/kernel';
import { said, worksOn, type SessionNow } from './hand-back.ts';
import type { createMailbox, LocalAddress, Message } from './mailbox/index.ts';
import type { PostOffice } from './post-office.ts';

/** `said`: undefined until read again, '' when nothing was said yet. `earlier`: the background tasks that ran when it came. */
type Work = { letter: string; since: string; earlier: string[]; tools: number; commands: Map<string, string>; said?: string; why?: string };
type SessionState = { state: 'busy' | 'awaiting' | 'idle'; since: string };
export type ProgressPorts = {
  state: string;
  mailbox(): Pick<ReturnType<typeof createMailbox>, 'letter' | 'now' | 'pending' | 'reached' | 'round' | 'tell' | 'ticketOf'>;
  office(): Pick<PostOffice, 'answered' | 'stopped'>;
  session(id: string): SessionNow | undefined;
  isPublic(id: string): boolean;
  registered(profile: string, id: string): boolean;
  passesOn(id: string): boolean;
};

const boxOf = (id: string): LocalAddress => `session:${id}`;
const idOf = (box: LocalAddress) => box.slice('session:'.length);
const lastWords = (text: string) => clip(mask(text).trim().split(/\n\s*\n/u).at(-1)!.replace(/\s+/gu, ' '), 200);

/** What each session does about the letter that opened its turn, until it stops; its writer is told once when that was without an answer. */
export function createProgress({ state, mailbox, office, session, isPublic, registered, passesOn }: ProgressPorts) {
  const file = join(state, 'letters-in-hand.json');
  const states = new Map<string, SessionState>();
  const works = new Map<string, Work>((existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as [string, string, string][] : [])
    .map(([id, letter, since]) => [id, { letter, since, earlier: [], tools: 0, commands: new Map(), why: '对方主机中途退出，没做完。' }]));
  const keep = () => write(file, Buffer.from(JSON.stringify([...works].map(([id, { letter, since }]) => [id, letter, since]))), 0o600);

  /** Only the side that opened a matter waits for an answer; a task's result is handed back by itself. */
  function asks({ id, source, aihub, fromStart, task }: Message): boolean {
    if ((source !== 'agent' && source !== 'butler') || task) return false;
    if (aihub) return fromStart === true;
    const round = mailbox().round(id)?.round;
    return round?.writer === 'from' && round.lastId === id;
  }
  function settled(letter: Message, id: string, since: string): boolean {
    if (letter.aihub) return office().answered(letter, id, since);
    const { lastId, state } = mailbox().round(letter.id)!.round;
    return lastId !== letter.id || state === 'done' ||
      mailbox().reached(letter.from as LocalAddress).some(({ from, source, at }) => from === boxOf(id) && source !== 'system' && at >= since);
  }
  const leavesHost = (id: string, letter: Message) => letter.sender?.own === true || isPublic(id);

  function over(id: string, turned?: { to?: Message }): void {
    const work = works.get(id);
    if (!work || (!turned && session(id)!.background.some(task => !work.earlier.includes(task)))) return;
    const letter = mailbox().letter(work.letter, boxOf(id))!;
    const replaced = letter.aihub && [turned?.to, ...mailbox().pending([boxOf(id)]).map(({ message }) => message)]
      .some(next => next !== undefined && next.conversation === letter.conversation && asks(next));
    if (!replaced && !mailbox().ticketOf(boxOf(id)) && !settled(letter, id, work.since)) {
      const last = lastSaid(id, work);
      const text = [`你写的信「${clip(letter.text.trim().split('\n', 1)[0]!, 40)}」对方没有回：${work.why ?? (turned ? '它转去做别的事了，没有写回信。' : '它做完了这一轮，没有写回信。')}`,
        ...(last ? [`它最后说：「${last}」`] : []),
        `只通知这一次，不用回这条通知。先告诉用户；用户要接着问，再用 pf msg reply ${letter.id} --text "…"。`].join('\n');
      if (!letter.aihub) mailbox().tell(letter.from as LocalAddress, { id: `stopped:${letter.id}`, from: boxOf(id), text, ...(letter.forMate && { forMate: true as const }) });
      else if (leavesHost(id, letter)) office().stopped(letter, id, text);
    }
    works.delete(id);
    keep();
  }

  function row(id: string, event: Record<string, unknown>): void {
    const current = session(id);
    if (!current) return;
    const now = new Date().toISOString(), next = current.awaiting ? 'awaiting' : current.running || current.background.length ? 'busy' : 'idle';
    if (states.get(id)?.state !== next) states.set(id, { state: next, since: now });
    const { opener } = current, message = event.type === 'message_end' ? event.message as { role?: string; requestId?: string } : undefined;
    const before = works.get(id);
    if (before && current.running) {
      if (worksOn([{ id: before.letter }], opener) && !(opener === 'own' && before.earlier.length)) before.why = undefined;
      else over(id, { to: opener === undefined ? undefined : mailbox().letter(opener, boxOf(id)) });
    }
    if (message?.role === 'user' && opener !== undefined && message.requestId === opener) {
      const letter = mailbox().letter(opener, boxOf(id));
      if (letter && asks(letter) && !passesOn(id)) {
        works.set(id, { letter: letter.id, since: now, earlier: current.background, tools: 0, commands: new Map() });
        keep();
      }
    }
    const work = works.get(id);
    if (!work) return;
    if (message?.role === 'assistant') work.said = undefined;
    const { type, kind, toolCallId, toolName, taskId, status, startedAt } = event;
    if (type === 'tool_execution_start') {
      work.tools++;
      if (kind === 'execute' || /^bash$/iu.test(String(toolName))) work.commands.set(String(toolCallId), now);
    } else if (type === 'tool_execution_end') work.commands.delete(String(toolCallId));
    else if (type === 'background_task' && kind === 'bash') {
      if (status === 'running') work.commands.set(String(taskId), new Date(Number(startedAt)).toISOString());
      else work.commands.delete(String(taskId));
    }
  }

  const lastSaid = (id: string, work: Work) => work.said ??= lastWords(said([{ id: work.letter }],
    { answers: since => session(id)!.answers(since).filter(({ aside }) => !aside) })[0]!);
  function progressOf(id: string, work: Work): AgentProgress {
    const { since, tools, commands } = work, now = states.get(id), last = lastSaid(id, work), command = [...commands.values()].sort()[0];
    return { ...(now?.state === 'awaiting' ? { state: 'awaiting', since: now.since } : { state: 'working', since }), tools,
      ...(last && { said: last }), ...(command && { command }) };
  }
  const queued = (address?: LocalAddress) => mailbox().pending(address && [address]).filter(({ message }) => asks(message));

  return {
    row, over,
    /** Its turn failed or was stopped: the reason, should no more come of it. */
    failed(id: string, why: string): void {
      const work = works.get(id);
      if (work) work.why = why;
    },
    /** Of a letter that waits for its answer from a session of this host. */
    standing(letter: string, reader: LocalAddress): LetterStanding {
      const id = idOf(reader), work = works.get(id);
      if (work?.letter === letter) return { progress: progressOf(id, work) };
      if (mailbox().letter(`stopped:${letter}`)) return { answer: 'stopped', progress: states.get(id) };
      const waits = queued(reader).find(({ message }) => message.id === letter);
      return { ...(waits && { progress: { state: 'queued', since: waits.message.at } }) };
    },
    /** For the heartbeat to one AIHub. */
    agents: (profile: string): api.AgentState[] => [...states].filter(([id]) => session(id) && registered(profile, id)).map(([id, now]) => ({ id, ...now })),
    letters: (profile: string): api.LetterProgress[] => [
      ...[...works].map(([id, work]) => ({ id, letter: mailbox().letter(work.letter, boxOf(id))!, now: () => progressOf(id, work) })),
      ...queued().map(({ address, message }) => ({ id: idOf(address), letter: message, now: (): AgentProgress => ({ state: 'queued', since: message.at }) })),
    ].filter(({ id, letter }) => session(id) && letter.aihub === profile && leavesHost(id, letter)).map(({ letter, now }) => ({ id: letter.id, ...now() })),
  };
}
export type Progress = ReturnType<typeof createProgress>;
