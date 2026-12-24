import { useEffect, useRef, useState } from 'react';
import { answerTicket, type ButlerPending } from './butler-client.ts';
import type { RunSnapshot } from './RunView.tsx';

/** `seq`: the run's last record when it was answered, or as first read after. */
type Answered = { item: ButlerPending; label: string; seq?: number };
export type Answers = ReturnType<typeof useAnswers>;

/** The one way a ticket's owner answers it, from a question's buttons or the composer: one answer at a time. */
export function useAnswers({ wi, asks = [], snapshot, onAnswered }: {
  wi: string; asks?: readonly ButlerPending[]; snapshot?: RunSnapshot; onAnswered?: () => void;
}) {
  // What was answered here: it is not asked again, whether or not the host's next read still lists it.
  const [answered, setAnswered] = useState<readonly Answered[]>([]);
  // The question 「我来说」 was pressed on: what is typed answers it for as long as it is open.
  const [chosen, choose] = useState<string>();
  // The run as it stood when it was last answered: until it is read again it only looks stopped.
  const seq = snapshot?.ledger.at(-1)?.seq;
  const [answeredAt, setAnsweredAt] = useState<number>();
  useEffect(() => {
    if (seq !== undefined && answered.some(row => row.seq === undefined)) setAnswered(current => current.map(row => ({ ...row, seq: row.seq ?? seq })));
  }, [seq, answered]);
  const sending = useRef<Promise<unknown>>(undefined);
  async function give(id: string, reply?: string, about?: Answered) {
    if (sending.current) throw Object.assign(new Error('上一条答复还在发送，请稍候。'), { until: sending.current });
    try {
      await (sending.current = answerTicket(id, reply));
      if (about) setAnswered(current => [...current, { ...about, seq }]);
      setAnsweredAt(seq);
    } finally {
      sending.current = undefined;
      onAnswered?.();
    }
  }
  // An answer stays in view until the butler decided what comes next; the run going on alone writes a record at once.
  const shown = answered.filter(row => row.seq === undefined
    || !snapshot?.ledger.some(entry => entry.seq > row.seq! && entry.change.kind === 'decision'));
  const open = asks.filter(item => !answered.some(row => row.item.id === item.id));
  // While the ticket waits for its owner, the composer answers it: the chosen or newest question, else the stopped run itself.
  const question = open.find(item => item.id === chosen)
    ?? open.reduce<ButlerPending | undefined>((newest, item) => newest && newest.at >= item.at ? newest : item, undefined);
  const waiting = snapshot?.run.awaiting === 'owner';
  const onAnswer = question || waiting
    ? (text: string) => give(question?.id ?? wi, text, question && { item: question, label: text }) : undefined;
  return { open, answered: shown, give, choose, question, onAnswer, waiting, stopped: waiting && !open.length && answeredAt !== seq };
}
