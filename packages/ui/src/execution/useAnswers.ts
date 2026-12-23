import { useRef, useState } from 'react';
import { answerTicket, type ButlerPending } from './butler-client.ts';
import type { RunSnapshot } from './RunView.tsx';

type Answered = { item: ButlerPending; label: string };
export type Answers = ReturnType<typeof useAnswers>;

/** The one way a ticket's owner answers it, from a question's buttons or the composer: one answer at a time. */
export function useAnswers({ wi, asks = [], snapshot, onAnswered }: {
  wi: string; asks?: readonly ButlerPending[]; snapshot?: RunSnapshot; onAnswered?: () => void;
}) {
  // Answered questions stay on screen greyed; the host's next read omits them.
  const [answered, setAnswered] = useState<readonly Answered[]>([]);
  // The question 「我来说」 was pressed on: what is typed answers it for as long as it is open.
  const [chosen, choose] = useState<string>();
  // The run as it stood when it was last answered: until it is read again it only looks stopped.
  const seq = snapshot?.ledger.at(-1)?.seq;
  const [answeredAt, setAnsweredAt] = useState<number>();
  const sending = useRef<Promise<unknown>>(undefined);
  async function give(id: string, reply?: string, about?: Answered) {
    if (sending.current) throw Object.assign(new Error('上一条答复还在发送，请稍候。'), { until: sending.current });
    try {
      await (sending.current = answerTicket(id, reply));
      if (about) setAnswered(current => [...current, about]);
      setAnsweredAt(seq);
    } finally {
      sending.current = undefined;
      onAnswered?.();
    }
  }
  const open = asks.filter(item => !answered.some(row => row.item.id === item.id));
  // While the ticket waits for its owner, the composer answers it: the chosen or newest question, else the stopped run itself.
  const question = open.find(item => item.id === chosen)
    ?? open.reduce<ButlerPending | undefined>((newest, item) => newest && newest.at >= item.at ? newest : item, undefined);
  const waiting = snapshot?.run.awaiting === 'owner';
  const onAnswer = question || waiting
    ? (text: string) => give(question?.id ?? wi, text, question && { item: question, label: text }) : undefined;
  return { open, answered, give, choose, question, onAnswer, waiting, stopped: waiting && !open.length && answeredAt !== seq };
}
