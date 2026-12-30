import { useState, useSyncExternalStore } from 'react';
import { errorText, harnessLabel } from '@polyforge/contract';
import type { Connection, Session } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { toast } from '../kit/ui/index.ts';
import { ActivityMark } from './SessionRows.tsx';
import { backgroundSessions, sessionActivity, workText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';

type Activity = (id: string) => SessionActivity | undefined;
export type StartedWork = { row: Session; activity: SessionActivity; running: boolean };

export const startedWith = ({ agent, harness }: Session) => [agent?.name, harnessLabel(harness)].filter(Boolean).join(' · ');

export function startedSummary(rows: readonly Session[], activity: Activity) {
  const states = rows.map(row => workText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return `派出 ${rows.length} 个${most ? ` · ${states.filter(state => state === most).length} 个${most}` : ''}`;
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
      <ActivityMark activity={activity} />
      <span className="session-running-name">{row.title}</span>
      <span className="session-running-time">{startedWith(row)}</span>
      <span className="session-running-time">{workText(activity)}</span>
    </button>
    {running && <button type="button" aria-label={`停止「${row.title}」`} disabled={stopping} onClick={() => void stop()}>
      <SessionIcon name="stop" />停止</button>}
  </li>;
}

export function RelatedSession({ session, connection, onOpen, onRestore }: { session: Session; connection: Connection; onOpen?: (row: Session) => void; onRestore?: (row: Session) => void }) {
  const { id, startedBy, handedTo } = session;
  const { sessions } = connection.list;
  const other = sessions.find(row => handedTo ? row.id === handedTo : startedBy ? row.id === startedBy : row.handedTo === id);
  if (!other && !startedBy) return null;
  const [text, back] = !other ? ['由已删除的会话派出']
    : handedTo ? [`已交接给「${other.title}」，写给它的信也转过去了`, '去新会话']
    : startedBy ? [`由「${other.title}」${other.archived ? '（已归档）派出' : '派出，做完把结论交回去'}`, '回到那个会话']
    : [`从「${other.title}」交接来`, '看原来的'];
  const old = handedTo ? session : other?.handedTo === id ? other : undefined;
  return <div className="session-started-by"><SessionIcon name={startedBy ? 'spark' : 'flow'} />
    <span>{text}</span>
    {other && onOpen && <button type="button" className="session-link" onClick={() => onOpen(other)}>{back}</button>}
    {old && onRestore && <button type="button" className="session-link" onClick={() => onRestore(old)}>换回去</button>}</div>;
}
