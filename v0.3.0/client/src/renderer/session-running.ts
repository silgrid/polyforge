import type { BackgroundTask } from '../shared/contract.ts';
import { formatTurnDuration } from './session-turns.ts';

/**
 * The running list above the composer (pi-web ClaudeSubagentRunningList / PiRunningList): the sub-agents still running
 * that the live turn reports on, then the background work still running, each earliest first. `target` is the key of
 * the transcript card an item opens; `startedAt` is unknown for a sub-agent picked up without a reported start.
 */
export type RunningItem = { key: string; kind: BackgroundTask['kind']; name: string; startedAt?: number; target?: string };

type Run = { key: string; name: string; args?: Record<string, unknown>; agent?: { status: string; startedAt?: number }; startedAt?: number };

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const order = (item: RunningItem) => item.startedAt ?? Number.MAX_SAFE_INTEGER;
const earliest = (items: RunningItem[]) => items.sort((a, b) => order(a) - order(b));

export function runningWork(runs: { live: boolean; current: ReadonlyMap<string, Run> },
  saved: readonly { key: string; args?: Record<string, unknown> }[] = [], tasks: readonly BackgroundTask[] = []): RunningItem[] {
  const agents = !runs.live ? [] : Array.from(runs.current.values()).filter(run => run.agent?.status === 'running').map((run): RunningItem => {
    const args = run.args ?? saved.find(tool => tool.key === run.key)?.args;
    const startedAt = run.agent?.startedAt ?? run.startedAt;
    return { key: run.key, kind: 'agent', name: text(args?.description) ?? text(args?.subagent_type) ?? run.name, target: run.key,
      ...(startedAt === undefined ? {} : { startedAt }) };
  });
  // A background sub-agent the runtime also reports as a task is listed once, as the sub-agent.
  const listed = new Set(agents.map(item => item.target));
  const work = tasks.filter(task => task.status === 'running' && !(task.toolKey && listed.has(task.toolKey))).map((task): RunningItem => ({
    key: `task:${task.taskId}`, kind: task.kind, name: task.label || task.taskId,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }), ...(task.toolKey ? { target: task.toolKey } : {}),
  }));
  return [...earliest(agents), ...earliest(work)];
}

/** Time since the start, as a turn's duration reads; — when the start is unknown. */
export const elapsed = (startedAt: number | undefined, now: number) => startedAt === undefined ? '—' : formatTurnDuration(now - startedAt);
