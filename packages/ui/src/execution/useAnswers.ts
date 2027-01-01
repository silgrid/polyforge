import { useSyncExternalStore } from 'react';
import { errorText, isRunID, randomUuid } from '@polyforge/contract';
import { project as replay, stoodAt, type LedgerEntry, type Run } from '@polyforge/execution/model';
import { sendQueue } from '@polyforge/ui/session/model';
import { answerQuestion, readButlers, runAsks, type ButlerPending } from './butler-client.ts';
import type { RunSnapshot } from './RunView.tsx';

type Place = { hub: string; project: string; wi: string; slug?: string };
export type Asking = ReturnType<typeof useAnswers>;

function askedIn({ ledger }: RunSnapshot, { hub, project, wi }: Place): ButlerPending[] {
  let run: Run | undefined, asked: LedgerEntry | undefined;
  for (const entry of ledger) {
    run = replay(wi, run, entry);
    if (run.status !== 'needs_owner') asked = undefined;
    else if (entry.change.kind === 'decision' && !entry.change.held) asked = entry;
  }
  if (asked?.change.kind !== 'decision') return [];
  const { question, options = [], target, why } = asked.change;
  const [title, ...rest] = (question ?? `退回已经到上限，还想退回 ${target}：${why}`).trim().split('\n'), body = rest.join('\n').trim();
  return [{ id: String(asked.seq), at: asked.at, title: title!, options, cell: hub, project, slug: wi, ...(body && { body }) }];
}

const newest = (asks: readonly ButlerPending[]) => asks.reduce<ButlerPending | undefined>((last, item) => last && last.at > item.at ? last : item, undefined);

export function useAnswers({ asks = [], snapshot, session, onAnswered, ...place }: Place & {
  asks?: readonly ButlerPending[]; snapshot?: RunSnapshot; session?: string; onAnswered?: () => void;
}) {
  const { hub, project, wi, slug } = place, outbox = sendQueue();
  const sending = useSyncExternalStore(outbox.subscribe, () => session !== undefined && outbox.list(session).length > 0);
  const open = !isRunID(wi) ? asks : snapshot ? askedIn(snapshot, place) : [], question = newest(open);
  const stopped = snapshot?.run.awaiting === 'owner', asked = stopped ? stoodAt(snapshot.run, snapshot.ledger) : undefined;
  async function checkQuestion() {
    if (isRunID(wi)) return;
    try {
      const latest = newest(runAsks((await readButlers()).rows, hub, project, [wi, slug]));
      if (latest?.id === question?.id) return;
      onAnswered?.();
      return '问题已经换了，这句没有发出。';
    } catch (error) { return `无法核对提问，这句没有发出。${errorText(error)}`; }
  }
  const onAnswer = isRunID(wi) || stopped || !question ? undefined : async (text: string) => {
    try {
      await answerQuestion(question.id, text);
    } finally { onAnswered?.(); }
  };
  async function pick(to: string, text: string) {
    const refused = await checkQuestion();
    if (refused) throw new Error(refused);
    if (onAnswer) return onAnswer(text);
    outbox.add({ session: to, requestId: randomUuid(), text, images: [], kind: 'prompt', state: 'held', ...(asked !== undefined && { asked }) });
  }
  const slots = { asked, onAnswer, onBeforeSend: !isRunID(wi) && (stopped || question) ? checkQuestion : undefined,
    placeholder: question ? '或者直接写你的回答…' : stopped ? '发送消息即可继续…' : undefined };
  return { wi, open, question, stopped, held: snapshot?.run.held, slots, sending, pick, onAnswered };
}
