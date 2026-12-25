import { useEffect, useState } from 'react';
import type { AgentIndex, AgentRound } from '@polyforge/contract';

export const roundKey = ({ id, profile = '' }: Pick<AgentRound, 'id' | 'profile'>) => `${profile}/${id}`;

/** The session a waiting round was given to, for the letter that was its last by then. */
type Taken = Readonly<Record<string, { lastId: string; session: string }>>;

// Kept on this device, as the folded groups are: the host learns who takes a round over from that session's answer.
const takenKey = 'polyforge.agent-taken';
function storedTaken(): Taken {
  try { return JSON.parse(globalThis.localStorage?.getItem(takenKey) ?? '{}') as Taken; } catch { return {}; }
}
function storeTaken(taken: Taken) {
  try {
    if (Object.keys(taken).length) globalThis.localStorage?.setItem(takenKey, JSON.stringify(taken));
    else globalThis.localStorage?.removeItem(takenKey);
  } catch { /* storage denied: this page only */ }
}

const replacing = new Set<(left: string, next: string) => void>();
/** Session `next` stands in for `left`, with its draft: what was given to that one is given to it. */
export function sessionReplaced(left: string, next: string) { for (const replace of replacing) replace(left, next); }

/**
 * The waiting rounds the owner gave to a session that has not answered yet. `sessionName`: how a session is called that can
 * still answer. One is over with a new letter, once the round waits no more, or without its session.
 */
export function useTakenRounds(sessionName: (id: string) => string | undefined) {
  const [taken, setTaken] = useState(storedTaken);
  const keep = (next: Taken) => { setTaken(next); storeTaken(next); };
  useEffect(() => {
    const replace = (left: string, next: string) => {
      if (Object.values(taken).some(({ session }) => session === left)) {
        keep(Object.fromEntries(Object.entries(taken).map(([key, mark]) => [key, mark.session === left ? { ...mark, session: next } : mark])));
      }
    };
    replacing.add(replace);
    return () => void replacing.delete(replace);
  }, [taken]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    any: Object.keys(taken).length > 0,
    take: ({ lastId, ...round }: Pick<AgentRound, 'id' | 'profile' | 'lastId'>, session: string) => keep({ ...taken, [roundKey(round)]: { lastId, session } }),
    by(round: Pick<AgentRound, 'id' | 'profile' | 'lastId'> & { state?: AgentRound['state'] }): { session: string; name: string } | undefined {
      const mark = round.state === 'pending' ? taken[roundKey(round)] : undefined;
      const name = mark?.lastId === round.lastId ? sessionName(mark.session) : undefined;
      return mark && name !== undefined ? { session: mark.session, name } : undefined;
    },
    /** Drops what is over, going by what the host just answered; a round it did not list may still wait. */
    useSettled(data: AgentIndex | undefined) {
      const gone = Object.values(taken).map(({ session }) => session).filter(session => sessionName(session) === undefined).join(' ');
      useEffect(() => {
        const { rows, total } = data?.groups.pending ?? {};
        if (!rows) return;
        const left = Object.entries(taken).filter(([key, { lastId, session }]) => {
          if (sessionName(session) === undefined) return false;
          const row = rows.find(row => roundKey(row) === key);
          return row ? row.lastId === lastId : rows.length < total! || data!.missing.some(({ profile }) => key.startsWith(`${profile}/`));
        });
        if (left.length < Object.keys(taken).length) keep(Object.fromEntries(left));
      }, [data, taken, gone]); // eslint-disable-line react-hooks/exhaustive-deps
    },
  };
}
