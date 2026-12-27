import type { BackgroundTask } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';

/**
 * The running list above the composer (pi-web ClaudeSubagentRunningList / PiRunningList): the sub-agents still running
 * that the live turn reports on and the Pi background sub-agents, then the background work still running, each earliest
 * first, then the session's timers, the next to run first. `target` is the key of the transcript card an item opens; `task` the background work whose detail it opens
 * instead (the Pi extensions' tasks and sub-agents, `BackgroundTask.detail`); `startedAt` is unknown for a sub-agent
 * picked up without a reported start.
 */
export type RunningItem = { key: string; kind: BackgroundTask['kind']; name: string; startedAt?: number; target?: string; task?: string;
  /** When a timer (`kind: 'cron'`) next runs. */
  nextAt?: number;
  /** A sub-agent that ended its turn to wait on its own background commands: since when, and how many still run. */
  waiting?: { since: number; running: number };
};

const waitingOf = (task?: BackgroundTask): Pick<RunningItem, 'waiting'> => task?.waiting
  ? { waiting: { since: task.waiting.since, running: task.waiting.tasks.filter(item => item.status === 'running').length } } : {};

type Run = { key: string; name: string; args?: Record<string, unknown>; agent?: { status: string; startedAt?: number }; startedAt?: number };

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const order = (item: RunningItem) => item.startedAt ?? Number.MAX_SAFE_INTEGER;
const earliest = (items: RunningItem[]) => items.sort((a, b) => order(a) - order(b));

export function runningWork(runs: { live: boolean; current: ReadonlyMap<string, Run> },
  saved: readonly { key: string; args?: Record<string, unknown> }[] = [], tasks: readonly BackgroundTask[] = []): RunningItem[] {
  // Background work by its card: the sub-agent listed for that card reads as the work's detail does, and opens it.
  const reported = new Map(tasks.flatMap(task => task.status === 'running' && task.toolKey ? [[task.toolKey, task]] : []));
  const agents = !runs.live ? [] : Array.from(runs.current.values()).filter(run => run.agent?.status === 'running').map((run): RunningItem => {
    const args = run.args ?? saved.find(tool => tool.key === run.key)?.args;
    const task = reported.get(run.key);
    const startedAt = task?.startedAt ?? run.agent?.startedAt ?? run.startedAt;
    return { key: run.key, kind: 'agent', name: text(task?.label) ?? text(args?.description) ?? text(args?.subagent_type) ?? run.name, target: run.key,
      ...(startedAt === undefined ? {} : { startedAt }), ...(task?.detail ? { task: task.taskId } : {}), ...waitingOf(task) };
  });
  // A background sub-agent the runtime also reports as a task is listed once, as the sub-agent.
  const listed = new Set(agents.map(item => item.target));
  const timers = tasks.filter(task => task.kind === 'cron').sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
    .map((task): RunningItem => ({ key: `task:${task.taskId}`, kind: 'cron', name: task.label, ...(task.nextAt === undefined ? {} : { nextAt: task.nextAt }) }));
  const work = tasks.filter(task => task.kind !== 'cron' && task.status === 'running' && !(task.toolKey && listed.has(task.toolKey))).map((task): RunningItem => ({
    key: `task:${task.taskId}`, kind: task.kind, name: task.label || task.taskId,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }), ...(task.toolKey ? { target: task.toolKey } : {}),
    ...(task.detail ? { task: task.taskId } : {}), ...waitingOf(task),
  }));
  // A Pi background sub-agent (`kind: 'agent'`) lists among the sub-agents, as it would while its turn reports on it.
  return [...earliest([...agents, ...work.filter(item => item.kind === 'agent')]), ...earliest(work.filter(item => item.kind !== 'agent')), ...timers];
}

/** A log as far as the page has read it: the text of bytes `start`–`end` of the `total` written. */
export type LogRange = { text: string; start: number; end: number; total: number };

/** The most of a log the page keeps: a growing tail drops its start past it, reading back stops at it. */
export const logLimit = 1024 * 1024;
/** A log kept up to logLimit (a cut at a character boundary keeps up to 3 bytes less). */
export const fullLog = (range: LogRange) => range.end - range.start > logLimit - 4;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/**
 * The log after a newer excerpt `next` (a tail, or the bytes before `range.start`): contiguous text grows on either side;
 * a tail that starts past the end read so far replaces it (the bytes between are not loaded, scrolling back reads them).
 * A tail keeps the last `limit` bytes, the start moved past the ones dropped.
 */
export function mergeLog(range: LogRange | undefined, next: { text: string; startByte: number; endByte: number; totalBytes: number },
  limit = logLimit): LogRange {
  const fresh = { text: next.text, start: next.startByte, end: next.endByte, total: next.totalBytes };
  if (!range) return fresh;
  // The bytes just before the ones read: prepended.
  if (next.endByte === range.start && next.startByte < range.start) return { ...range, text: next.text + range.text, start: next.startByte };
  if (next.startByte < range.start || next.startByte > range.end || next.endByte < range.end) return fresh;
  // A tail overlapping or adjoining the end read so far: keep the bytes before it, then the tail, at most `limit` of them.
  const kept = utf8.encode(range.text).subarray(0, next.startByte - range.start);
  const tail = utf8.encode(next.text);
  const merged = new Uint8Array(kept.length + tail.length);
  merged.set(kept);
  merged.set(tail, kept.length);
  let cut = Math.max(0, merged.length - limit);
  while (cut < merged.length && (merged[cut] & 0xc0) === 0x80) cut++;
  return { text: fromUtf8.decode(merged.subarray(cut)), start: range.start + cut, end: next.endByte, total: next.totalBytes };
}

/** Time since the start, as a turn's duration reads; — when the start is unknown. */
export const elapsed = (startedAt: number | undefined, now: number) => startedAt === undefined ? '—' : formatDuration(now - startedAt);
