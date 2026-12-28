import type { BackgroundTask } from '@polyforge/contract';
import { backgroundTask } from '@polyforge/contract';
import { validId } from './http-outcome.ts';

export type HostBackground = { live: boolean; sessions: ReadonlyMap<string, readonly BackgroundTask[]> };

const none: readonly BackgroundTask[] = [];
let state: HostBackground = { live: false, sessions: new Map() };
const listeners = new Set<() => void>();

function publish(next: HostBackground) {
  state = next;
  for (const listener of listeners) listener();
}

function withTask(sessions: ReadonlyMap<string, readonly BackgroundTask[]>, session: string, task: BackgroundTask) {
  const next = new Map(sessions);
  const tasks = [...(sessions.get(session) ?? none).filter(item => item.taskId !== task.taskId), ...task.status === 'running' ? [task] : []];
  if (tasks.length) next.set(session, tasks);
  else next.delete(session);
  return next;
}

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

export function hostBackgroundLost() {
  if (state.live) publish({ live: false, sessions: state.sessions });
}

export function hostBackground(): HostBackground {
  return state;
}

export function onHostBackground(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
