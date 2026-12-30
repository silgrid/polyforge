import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Connection, Session, Transport } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { call } from '../kit/transport.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { activityText, backgroundSessions, sessionActivity, workText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { elapsed } from './session-running.ts';
import { DialogCard } from './SessionDialog.tsx';
import type { OpenDialog } from './SessionDialog.tsx';
import { watchSession } from './started-session.ts';
import { nowOf } from './model/session-groups.ts';

type Activity = (id: string) => SessionActivity | undefined;
/** Without `activity` it is done. */
export type StartedWork = { row: Session; activity?: SessionActivity; since?: number };

export function workSummary(rows: readonly Session[], activity: Activity) {
  const states = rows.map(row => workText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return most && `${states.filter(state => state === most).length} 个${most}`;
}

export function useStartedWork(id: string, { list }: Connection): StartedWork[] {
  const host = useSyncExternalStore(onHostBackground, hostBackground);
  const activityOf = sessionActivity([], list, new Set(), backgroundSessions(list, host));
  return list.sessions.filter(row => row.startedBy === id && !row.archived).map(row => ({ row, activity: activityOf(row.id), since: list.workingSince?.[row.id] }));
}

export const startedState = (activity?: SessionActivity) => activity === 'awaiting' ? workText(activity)! : activity ? activityText.running : '已结束';

/** What a started session asks its user, answered from the session that started it. */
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

export function StartedItem({ row, activity, since, now, onOpen }: StartedWork & { now: number; onOpen: () => void }) {
  const state = startedState(activity);
  return <li className="session-running-started">
    <button type="button" title={[row.agent?.name ?? '普通会话', row.title, harnessLabel(row.harness), state].join(' · ')} aria-haspopup="dialog" onClick={event => {
      event.currentTarget.focus(); // WebKit's click does not focus a button.
      onOpen();
    }}>
      {row.harness === 'unknown' ? <SessionIcon name="prompt" /> : <HarnessIcon harness={row.harness} />}
      <span className="session-running-name">{row.title}</span>
      <span className="session-running-state" data-activity={activity ?? 'done'}>{state}</span>
      {since !== undefined && activity !== 'awaiting' && <span className="session-running-time">{elapsed(since, now)}</span>}
    </button>
  </li>;
}

export function RelatedSession({ session, connection, onOpen, onRestore }: { session: Session; connection: Connection; onOpen?: (row: Session) => void; onRestore?: (row: Session) => void }) {
  const { id, startedBy, handedTo } = session;
  const { sessions } = connection.list;
  const given = sessions.find(row => row.id === (handedTo ?? startedBy));
  const other = handedTo || startedBy ? given && nowOf(sessions, given)
    : sessions.find(row => row.handedTo && !row.continued && nowOf(sessions, sessions.find(({ id }) => id === row.handedTo) ?? row).id === id);
  if (!other && !startedBy) return null;
  const [text, back] = !other ? ['由已删除的会话派出']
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
