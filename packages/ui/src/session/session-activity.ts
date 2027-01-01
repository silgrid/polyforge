import type { HostBackground } from '../kit/background-store.ts';
import type { Session, SessionList } from '@polyforge/contract';
import type { Pane } from './pane-layout.ts';

export type SessionActivity = 'running' | 'awaiting' | 'background' | 'unread';
export const activityText = { running: '运行中', awaiting: '待答复', background: '后台运行中', unread: '有新消息' } as const;

export const workText = (activity?: SessionActivity) =>
  activity === 'awaiting' ? '待答复' : activity === 'running' || activity === 'background' ? '运行中' : undefined;

export const unread = (row: Session) => row.lastMessageAt !== undefined && row.seenAt !== undefined && row.lastMessageAt > row.seenAt;

export function sessionsInView(panes: readonly Pane[], { page, narrow, selected }: { page: boolean; narrow: boolean; selected: number }) {
  return new Set(page ? panes.flatMap(pane => pane.active && (narrow ? pane.id === selected : !pane.collapsed) ? [pane.active] : []) : []);
}

export function backgroundSessions(list: Pick<SessionList, 'background'> | undefined, host: HostBackground): ReadonlySet<string> {
  return new Set(host.live ? [...host.sessions].flatMap(([id, tasks]) => tasks.some(task => task.kind !== 'cron') ? [id] : []) : list?.background);
}

export type ActivityOf = (id: string) => SessionActivity | undefined;

export function withStarted(activityOf: ActivityOf, rows: readonly Session[]): ActivityOf {
  const started = Map.groupBy(rows, row => row.startedBy);
  return id => {
    const own = activityOf(id), theirs = (started.get(id) ?? []).map(row => activityOf(row.id));
    if (theirs.includes('awaiting')) return 'awaiting';
    return own !== 'awaiting' && own !== 'running' && theirs.some(activity => activity === 'running' || activity === 'background') ? 'background' : own;
  };
}

export function sessionActivity(rows: readonly Session[], list: Pick<SessionList, 'running' | 'awaiting'> | undefined,
  inView: ReadonlySet<string>, background: ReadonlySet<string> = new Set()): ActivityOf {
  const byId = new Map(rows.map(row => [row.id, row]));
  const running = new Set(list?.running);
  const awaiting = new Set(list?.awaiting);
  return id => {
    if (awaiting.has(id)) return 'awaiting';
    if (running.has(id)) return 'running';
    if (background.has(id)) return 'background';
    const row = byId.get(id);
    return row && unread(row) && !inView.has(id) ? 'unread' : undefined;
  };
}
