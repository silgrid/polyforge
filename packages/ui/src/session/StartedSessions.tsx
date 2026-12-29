import { useState, useSyncExternalStore } from 'react';
import { errorText, harnessLabel } from '@polyforge/contract';
import type { Connection, Session } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { toast } from '../kit/ui/index.ts';
import { ActivityMark } from './SessionRows.tsx';
import { backgroundSessions, sessionActivity } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';

type Activity = (id: string) => SessionActivity | undefined;
export type StartedWork = { row: Session; activity: SessionActivity };

const stateText = (activity?: SessionActivity) =>
  activity === 'awaiting' ? '待确认' : activity === 'running' || activity === 'background' ? '在跑' : undefined;

export const startedWith = ({ agent, harness }: Session) => [agent?.name, harnessLabel(harness)].filter(Boolean).join(' · ');

export function startedSummary(rows: readonly Session[], activity: Activity) {
  const states = rows.map(row => stateText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return `派出 ${rows.length} 个${most ? ` · ${states.filter(state => state === most).length} 个${most}` : ''}`;
}

export function useStartedWork(id: string, { list }: Connection): StartedWork[] {
  const host = useSyncExternalStore(onHostBackground, hostBackground);
  const activityOf = sessionActivity([], list, new Set(), backgroundSessions(list, host));
  return list.sessions.filter(row => row.startedBy === id && !row.archived).flatMap(row => {
    const activity = activityOf(row.id);
    return activity ? [{ row, activity }] : [];
  });
}

export function StartedItem({ row, activity, onOpen, onStop }: StartedWork & { onOpen: () => void; onStop: () => Promise<unknown> }) {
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
      <span className="session-running-time">{stateText(activity)}</span>
    </button>
    {activity === 'running' && <button type="button" aria-label={`停止「${row.title}」`} disabled={stopping} onClick={() => void stop()}>
      <SessionIcon name="stop" />停止</button>}
  </li>;
}

export function StartedBy({ id, connection, onOpen }: { id: string; connection: Connection; onOpen?: (row: Session) => void }) {
  const parent = connection.list.sessions.find(row => row.id === id);
  return <div className="session-started-by"><SessionIcon name="spark" />
    <span>{parent ? `由「${parent.title}」${parent.archived ? '（已归档）派出' : '派出，做完把结论交回去'}` : '由已删除的会话派出'}</span>
    {parent && onOpen && <button type="button" className="session-link" onClick={() => onOpen(parent)}>回到那个会话</button>}</div>;
}
