import { useRef, useState } from 'react';
import { progressWords } from '@polyforge/contract';
import type { AgentIndex, AgentParty, AgentRound, Session } from '@polyforge/contract';
import { AgentProgressLine } from '../kit/AgentProgressLine.tsx';
import { partyName, roundStates } from '../kit/agent-party.ts';
import { hostJson } from '../kit/host-login.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { plainTitle } from '../kit/plain-lines.ts';
import { usePoll } from '../kit/poll.ts';
import { useNow } from '../kit/session-time.ts';
import { SessionPopover } from './SessionPopover.tsx';
import { dockPopover } from './SessionRunningList.tsx';

const nameOf = (to: AgentParty) => partyName(to.mine ? { ...to, name: `「${to.name ?? '未命名会话'}」` } : to);

export function AwaitedLetters({ session, sessions, running, onGone }: {
  session: string; sessions: readonly Session[]; running: boolean; onGone: () => void;
}) {
  const [rounds, setRounds] = useState<AgentRound[]>();
  const awaited = (rounds ?? []).filter(({ state, from, to }) => state === 'waiting' && from.session === session
    && sessions.find(({ id }) => id === to.session)?.startedBy !== session);
  const answered = useRef(false);
  const read = async (signal: AbortSignal) => {
    const { groups } = await hostJson('/api/agent-rounds?away=200&local=200', { signal, timeoutMs: 30_000 }) as AgentIndex;
    answered.current = true;
    setRounds([...groups.away!.rows, ...groups.local?.rows ?? []]);
  };
  usePoll(read, undefined, [running], !running || !answered.current);
  usePoll(read, awaited.length ? 15_000 : undefined, [], false);
  const now = useNow(60_000, awaited.length > 0), phone = usePhone();
  if (!awaited.length) return null;
  const [{ to, progress }] = awaited as [AgentRound];
  const one = awaited.length === 1, state = progress ? progressWords(progress, now, phone) : roundStates.waiting;
  const words = one ? `等${nameOf(to)}回信 · ${state}` : `等 ${awaited.length} 封回信`;
  return <SessionPopover {...dockPopover} label={words} buttonClassName={`${dockPopover.buttonClassName} session-awaited`} onGone={onGone}
    buttonContent={<span>{one && phone ? state : words}{one && !phone && progress?.said && <span className="agent-said">「{progress.said}」</span>}</span>}>
    {() => <ul className="session-awaited-list" aria-label="等回信的信">
      {awaited.map(round => <li key={round.id}>
        <strong>{nameOf(round.to)}</strong><small>{plainTitle(round.title)}</small><AgentProgressLine progress={round.progress} whole />
      </li>)}
    </ul>}
  </SessionPopover>;
}
