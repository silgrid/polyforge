import { harnessLabel } from '@polyforge/contract';
import type { Connection, Session } from '@polyforge/contract';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { SessionPopover } from './SessionPopover.tsx';
import { ActivityMark } from './SessionRows.tsx';
import type { SessionActivity } from './session-activity.ts';

type Activity = (id: string) => SessionActivity | undefined;

const stateText = (activity?: SessionActivity) =>
  activity === 'awaiting' ? '待确认' : activity === 'running' || activity === 'background' ? '在跑' : '已交回';

export const startedWith = ({ agent, harness }: Session) => [agent?.name, harnessLabel(harness)].filter(Boolean).join(' · ');

export function startedSummary(rows: readonly Session[], activity: Activity) {
  const states = rows.map(row => stateText(activity(row.id)));
  const most = (['待确认', '在跑'] as const).find(state => states.includes(state));
  return `派出 ${rows.length} 个${most ? ` · ${states.filter(state => state === most).length} 个${most}` : ''}`;
}

export function StartedSessions({ rows, activity, onOpen }: { rows: readonly Session[]; activity: Activity; onOpen: (row: Session) => void }) {
  const summary = startedSummary(rows, activity);
  return <SessionPopover label={summary} buttonClassName="session-background" buttonContent={summary}
    popoverClassName="session-running-popover session-popover" wide above=".session-notices:has(> .session-dialog)">
    {() => <ul className="session-running" aria-label="派出去的会话">
      {rows.map(row => {
        const state = activity(row.id);
        return <li key={row.id}><button type="button" onClick={() => onOpen(row)}>
          {state && state !== 'unread' ? <ActivityMark activity={state} /> : <SessionIcon name="check" />}
          <span className="session-running-name">{row.title}</span>
          <span className="session-running-time">{startedWith(row)}</span>
          <span className="session-running-time">{stateText(state)}</span>
        </button></li>;
      })}
    </ul>}
  </SessionPopover>;
}

export function StartedBy({ id, connection, onOpen }: { id: string; connection: Connection; onOpen?: (row: Session) => void }) {
  const parent = connection.list.sessions.find(row => row.id === id);
  return <div className="session-started-by"><SessionIcon name="spark" />
    <span>{parent ? `由「${parent.title}」${parent.archived ? '（已归档）派出' : '派出，做完把结论交回去'}` : '由已删除的会话派出'}</span>
    {parent && onOpen && <button type="button" className="session-link" onClick={() => onOpen(parent)}>回到那个会话</button>}</div>;
}
