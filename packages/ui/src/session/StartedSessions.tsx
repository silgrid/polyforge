import { useState, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type { Connection, Session } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { toast } from '../kit/ui/index.ts';
import { ActivityMark, RowFacts } from './SessionRows.tsx';
import { backgroundSessions, sessionActivity, workText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { nowOf } from './model/session-groups.ts';

type Activity = (id: string) => SessionActivity | undefined;
export type StartedWork = { row: Session; activity: SessionActivity; running: boolean };

export function workSummary(rows: readonly Session[], activity: Activity) {
  const states = rows.map(row => workText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return most && `${states.filter(state => state === most).length} 个${most}`;
}

export function useStartedWork(id: string, { list }: Connection): StartedWork[] {
  const host = useSyncExternalStore(onHostBackground, hostBackground);
  const activityOf = sessionActivity([], list, new Set(), backgroundSessions(list, host));
  return list.sessions.filter(row => row.startedBy === id && !row.archived).flatMap(row => {
    const activity = activityOf(row.id);
    return activity ? [{ row, activity, running: list.running.includes(row.id) }] : [];
  });
}

export function StartedItem({ row, activity, running, onOpen, onStop }: StartedWork & { onOpen: () => void; onStop: () => Promise<unknown> }) {
  const [stopping, setStopping] = useState(false);
  async function stop() {
    setStopping(true);
    try { await onStop(); }
    catch (error) { toast(`没能停止「${row.title}」：${errorText(error)}`, { tone: 'error' }); }
    finally { setStopping(false); }
  }
  return <li className="session-running-started">
    <button type="button" onClick={onOpen}>
      <span><ActivityMark activity={activity} /><span className="session-running-name">{row.title}</span>
        <span className="session-running-time">{workText(activity)}</span></span>
      <RowFacts row={row} started />
    </button>
    {running && <button type="button" aria-label={`停止「${row.title}」`} disabled={stopping} onClick={() => void stop()}>
      <SessionIcon name="stop" />停止</button>}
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
