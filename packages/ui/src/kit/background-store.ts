import type { BackgroundTask } from '@polyforge/contract';
import { backgroundTask } from '@polyforge/contract';
import { validId } from './http-outcome.ts';

/**
 * As the host's frames outside any channel report it (apps/station/src/event-stream.ts): the `backgrounds` of a page
 * stream's first frame, then `background` per report. `live` from that snapshot until the stream ends; a host that
 * sends no snapshot never makes it live, and the views keep what their own watches report.
 */
export type HostBackground = { live: boolean; sessions: ReadonlyMap<string, readonly BackgroundTask[]> };

const none: readonly BackgroundTask[] = [];
let state: HostBackground = { live: false, sessions: new Map() };
const listeners = new Set<() => void>();

function publish(next: HostBackground) {
  state = next;
  // A listener's failure never stops the others.
  for (const listener of listeners) try { listener(); } catch { /* not told */ }
}

function withTask(sessions: ReadonlyMap<string, readonly BackgroundTask[]>, session: string, task: BackgroundTask) {
  const next = new Map(sessions);
  const tasks = [...(sessions.get(session) ?? none).filter(item => item.taskId !== task.taskId), ...task.status === 'running' ? [task] : []];
  if (tasks.length) next.set(session, tasks);
  else next.delete(session);
  return next;
}

/** Frames of other types are not this store's. */
export function hostBackgroundFrame(frame: Record<string, unknown>) {
  if (frame.type === 'stream' && Array.isArray(frame.backgrounds)) {
    let sessions: ReadonlyMap<string, readonly BackgroundTask[]> = new Map();
    for (const item of frame.backgrounds) {
      const { session, task } = item && typeof item === 'object' ? item as Record<string, unknown> : {};
      const parsed = backgroundTask(task);
      if (validId(session) && parsed) sessions = withTask(sessions, session, parsed);
    }
    publish({ live: true, sessions });
  } else if (frame.type === 'stream') hostBackgroundLost();
  else if (frame.type === 'background' && state.live && validId(frame.session)) {
    const task = backgroundTask(frame.task);
    if (task) publish({ live: true, sessions: withTask(state.sessions, frame.session, task) });
  }
}

/** What the stream reported may be out of date until the next stream's snapshot. */
export function hostBackgroundLost() {
  if (state.live) publish({ live: false, sessions: state.sessions });
}

export function hostBackground(): HostBackground {
  return state;
}

/** For useSyncExternalStore; returns the unsubscribe. */
export function onHostBackground(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
