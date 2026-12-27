import type { HostBackground } from '../kit/background-store.ts';
import type { Session, SessionList } from '@polyforge/contract';
import type { Pane } from './pane-layout.ts';

// A session's status mark, after pi-web's session list (components/SessionSidebar.tsx SessionItem): waiting for an
// answer, else running, else idle with background work running, else messages the owner has not seen. One reading serves the sidebar's row (SessionRows.tsx) and
// the session's tab (SessionPanes.tsx), both drawn by SessionRows.tsx ActivityMark.

export type SessionActivity = 'running' | 'awaiting' | 'background' | 'unread';
/** The words a screen reader gives each mark (the row's and the tab's description). */
export const activityText = { running: '运行中', awaiting: '等待答复', background: '后台运行中', unread: '有新消息' } as const;

/** A message later than how far the owner has seen the session (the host keeps `seenAt`). */
export const unread = (row: Session) => row.lastMessageAt !== undefined && row.seenAt !== undefined && row.lastMessageAt > row.seenAt;

/**
 * The sessions in view, whose messages are seen as they arrive: on the conversation page, the active tab of each pane
 * shown — a phone (`narrow`) shows only the selected pane; another page covers them all.
 */
export function sessionsInView(panes: readonly Pane[], { page, narrow, selected }: { page: boolean; narrow: boolean; selected: number }) {
  return new Set(page ? panes.flatMap(pane => pane.active && (!narrow || pane.id === selected) ? [pane.active] : []) : []);
}

/**
 * The sessions with background work running: as the host's frames report it while they are live (background-store.ts),
 * else as the last list read did. A timer waiting for its time runs nothing.
 */
export function backgroundSessions(list: Pick<SessionList, 'background'> | undefined, host: HostBackground): ReadonlySet<string> {
  return new Set(host.live ? [...host.sessions].flatMap(([id, tasks]) => tasks.some(task => task.kind !== 'cron') ? [id] : []) : list?.background);
}

/**
 * Each session's mark by id, from one list read (`rows`, with the rows the page made that the host has not listed yet),
 * the sessions with background work (backgroundSessions) and the sessions in view (no green dot there). By id, so a
 * tab's own copy of its row — refreshed by list reads only — never gives a second answer.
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
