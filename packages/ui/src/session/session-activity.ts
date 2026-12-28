import type { HostBackground } from '../kit/background-store.ts';
import type { Session, SessionList } from '@polyforge/contract';
import type { Pane } from './pane-layout.ts';

// One reading serves the sidebar's row (SessionRows.tsx) and the session's tab (SessionPanes.tsx).

export type SessionActivity = 'running' | 'awaiting' | 'background' | 'unread';
/** For a screen reader. */
export const activityText = { running: '运行中', awaiting: '等待答复', background: '后台运行中', unread: '有新消息' } as const;

/** The host keeps `seenAt`. */
export const unread = (row: Session) => row.lastMessageAt !== undefined && row.seenAt !== undefined && row.lastMessageAt > row.seenAt;

/**
 * Their messages are seen as they arrive. A phone (`narrow`) shows only the selected pane; another page covers them
 * all.
 */
export function sessionsInView(panes: readonly Pane[], { page, narrow, selected }: { page: boolean; narrow: boolean; selected: number }) {
  return new Set(page ? panes.flatMap(pane => pane.active && (!narrow || pane.id === selected) ? [pane.active] : []) : []);
}

/**
 * The host's frames while they are live (background-store.ts), else the last list read. A timer waiting for its time
 * runs nothing.
 */
export function backgroundSessions(list: Pick<SessionList, 'background'> | undefined, host: HostBackground): ReadonlySet<string> {
  return new Set(host.live ? [...host.sessions].flatMap(([id, tasks]) => tasks.some(task => task.kind !== 'cron') ? [id] : []) : list?.background);
}

/**
 * `rows` also hold the ones the page made that the host has not listed yet. By id, so a tab's own copy of its row —
 * refreshed by list reads only — never gives a second answer.
 */
export function sessionActivity(rows: readonly Session[], list: Pick<SessionList, 'running' | 'awaiting'> | undefined,
  inView: ReadonlySet<string>, background: ReadonlySet<string> = new Set()): (id: string) => SessionActivity | undefined {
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
