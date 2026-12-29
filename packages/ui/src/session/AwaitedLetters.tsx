import { useState } from 'react';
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
  const [index, setIndex] = useState<AgentIndex>();
  const awaited = [...index?.groups.away!.rows ?? [], ...index?.groups.local?.rows ?? []].filter(({ state, from, to }) => state === 'waiting' && from.session === session
    && sessions.find(({ id }) => id === to.session)?.startedBy !== session);
  const read = async (signal: AbortSignal) => setIndex(await hostJson('/api/agent-rounds?away=200&local=200', { signal, timeoutMs: 30_000 }) as AgentIndex);
  usePoll(read, undefined, [running], !running || !index);
  usePoll(read, awaited.length || index?.missing.length ? 15_000 : undefined, [], false);
  const now = useNow(60_000, awaited.length > 0), phone = usePhone();
  if (!awaited.length) return null;
  const [{ to, progress }] = awaited as [AgentRound];
  const say = (short: boolean) => progress ? progressWords(progress, now, short) : roundStates.waiting;
  const one = awaited.length === 1, name = nameOf(to), words = one ? `等${name}回信 · ${say(false)}` : `等 ${awaited.length} 封回信`;
  const [state, command] = say(false).split(' · '), [word, time] = say(true).split('，');
  return <SessionPopover {...dockPopover} label={words} buttonClassName={`${dockPopover.buttonClassName} session-awaited`} onGone={onGone}
    buttonContent={!one || phone ? <span>{one ? say(true) : words}</span> : <>
      <span className="session-awaited-name"><span data-room="wide">等</span>{name}<span data-room="wide">回信</span></span>
      <span data-room="wide">· {state}</span>
      <span data-room="narrow">{word}{time && <span className="session-awaited-time">，{time}</span>}</span>
      <span className="session-awaited-more" data-room="wide">{command && `· ${command} `}{progress?.said && `「${progress.said}」`}</span>
    </>}>
    {() => <ul className="session-awaited-list" aria-label="等回信的信">
      {awaited.map(round => <li key={round.id}>
        <strong>{nameOf(round.to)}</strong><small>{plainTitle(round.title)}</small><AgentProgressLine progress={round.progress} whole />
      </li>)}
    </ul>}
  </SessionPopover>;
}
