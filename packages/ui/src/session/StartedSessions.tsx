import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Connection, Message, Session, Transport } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { formatDuration } from '../kit/format.ts';
import { SafeSessionMarkdown, WorkRefs } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { call } from '../kit/transport.ts';
import { HarnessMark } from './HarnessIcon.tsx';
import { backgroundSessions, sessionActivity, workText } from './session-activity.ts';
import type { ActivityOf } from './session-activity.ts';
import { elapsed } from './session-running.ts';
import { DialogCard } from './SessionDialog.tsx';
import type { OpenDialog } from './SessionDialog.tsx';
import { atWork, cardKey, startedCards, startedStates, watchSession } from './started-session.ts';
import type { StartedCard } from './started-session.ts';
import { latestStretchOf, stepStarter } from './model/session-groups.ts';

export type StartedWork = StartedCard & { since?: number };

export function workSummary(rows: readonly Session[], activity: ActivityOf) {
  const states = rows.map(row => workText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return most && `${states.filter(state => state === most).length} 个${most}`;
}

export function useStartedWork(id: string, { list }: Connection, titles: ReadonlyMap<string, string>, messages: readonly Message[]): StartedWork[] {
  const host = useSyncExternalStore(onHostBackground, hostBackground);
  return useMemo(() => startedCards(id, list.sessions, titles, messages, sessionActivity([], list, new Set(), backgroundSessions(list, host)))
    .map(card => ({ ...card, since: list.workingSince?.[card.row.id] })), [id, list, titles, messages, host]);
}

const cardStates = { awaiting: 'unknown', running: 'running', completed: 'success', failed: 'error', stopped: 'unknown', ended: 'success', archived: 'success' } as const;
const kindOf = ({ agent }: Session) => agent?.name ?? '普通会话';

export function StartedAgentCard({ card, onOpen }: { card: StartedCard; onOpen?: () => void }) {
  const { row, state, conclusion } = card;
  return <details className="session-tool" data-kind="agent" data-tool-key={cardKey(card)} data-state={cardStates[state]}>
    <summary>
      <span className="session-tool-label"><HarnessMark harness={row.harness} /><span title={row.title}>{row.title}</span></span>
      <span className="session-tool-status">{startedStates[state]}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-tool-body">
      {onOpen && <p><button type="button" className="session-tool-detail" onClick={onOpen}><HarnessMark harness={row.harness} />查看详情</button></p>}
      <p>{kindOf(row)} · {harnessLabel(row.harness)}</p>
      {conclusion ? <><p>结论</p><SafeSessionMarkdown text={conclusion} /></> : atWork(card) && <p>{state === 'awaiting' ? '它在等你答复，在输入框上面。' : '还没有结论。'}</p>}
    </div>
  </details>;
}

export function StartedDialogs({ transport, connectionKey: key, row: { id, title }, onActivity }: { transport: Transport; connectionKey: string; row: Session; onActivity?: () => void }) {
  const [dialogs, setDialogs] = useState<OpenDialog[]>([]);
  const [tries, setTries] = useState(0);
  const activity = useRef(onActivity);
  useLayoutEffect(() => { activity.current = onActivity; });
  useEffect(() => {
    let again: ReturnType<typeof setTimeout>;
    const { watch, close } = watchSession(transport, { key, id }, event => {
      if (event.type === 'dialog') setDialogs(open => [...open.filter(({ dialog }) => dialog.id !== event.dialog.id), { watch, dialog: event.dialog, attempted: event.attempted }]);
      else if (event.type === 'dialog-closed') {
        setDialogs(open => open.filter(({ dialog }) => dialog.id !== event.id));
        activity.current?.();
      }
      else if (event.type === 'lost') {
        setDialogs([]);
        clearTimeout(again);
        again = setTimeout(() => setTries(tries + 1), 2_000);
      }
    });
    return () => { clearTimeout(again); close(); };
  }, [transport, key, id, tries]);
  return dialogs.map(request => <DialogCard key={`${request.watch}:${request.dialog.id}`} request={request} from={title}
    onAnswer={answer => call(transport, 'answer', { key, id, watch: request.watch, requestId: request.dialog.id, answer })} />);
}

export function StartedItem({ now, onOpen, ...work }: StartedWork & { now: number; onOpen: () => void }) {
  const { row, state, since } = work, word = startedStates[state];
  const time = state === 'awaiting' ? undefined : atWork(work) ? since !== undefined && elapsed(since, now) : row.age?.worked !== undefined && formatDuration(row.age.worked);
  return <li className="session-running-started">
    <button type="button" title={[kindOf(row), row.title, harnessLabel(row.harness), word].join(' · ')} aria-haspopup="dialog" onClick={event => {
      event.currentTarget.focus(); // WebKit's click does not focus a button.
      onOpen();
    }}>
      <HarnessMark harness={row.harness} />
      <span className="session-running-name">{row.title}</span>
      <span className="session-running-state" data-state={state}>{word}</span>
      {time && <span className="session-running-time">{time}</span>}
    </button>
  </li>;
}

export function RelatedSession({ session, connection, onOpen, onRestore }: { session: Session; connection: Connection; onOpen?: (row: Session) => void; onRestore?: (row: Session) => void }) {
  const { id, startedBy, handedTo, run } = session, openRun = useContext(WorkRefs)?.run;
  const { sessions } = connection.list;
  const given = sessions.find(row => row.id === (handedTo ?? startedBy));
  const other = handedTo || startedBy ? given && latestStretchOf(sessions, given)
    : sessions.find(row => row.handedTo && !row.continued && latestStretchOf(sessions, sessions.find(({ id }) => id === row.handedTo) ?? row).id === id);
  if (run) return openRun && <div className="session-started-by"><SessionIcon name="flow" /><span>{session.title}</span>
    <button type="button" className="session-link" onClick={() => openRun(run.wi)}>看这次运行</button></div>;
  if (!other && !startedBy) return null;
  const [text, back] = !other ? [stepStarter(session) ?? '派它的会话不在列表里']
    : handedTo ? [`已交接给「${other.title}」，写给它的信也转过去了`, '去新会话']
    : startedBy ? [`由「${other.title}」${other.archived ? '（已归档）派出' : '派出，做完把结论交回去'}`, '回到那个会话']
    : [`从「${other.title}」交接来`, '看原来的'];
  const old = handedTo ? session : startedBy ? undefined : other;
  let last = old;
  for (let next = last; next; next = sessions.find(row => row.id === next!.handedTo)) last = next;
  return <div className="session-started-by"><SessionIcon name={startedBy ? 'spark' : 'flow'} />
    <span>{text}</span>
    {other && onOpen && <button type="button" className="session-link" onClick={() => onOpen(other)}>{back}</button>}
    {old && onRestore && !last!.onDuty && <button type="button" className="session-link" onClick={() => onRestore(old)}>换回去</button>}</div>;
}
