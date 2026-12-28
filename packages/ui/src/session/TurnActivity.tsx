import { useEffect, useLayoutEffect, useState } from 'react';
import type { Event } from '@polyforge/contract';
import { formatBytes, formatDuration } from '../kit/format.ts';

/** A part of the reply that shows no text (contract.ts `activity`). */
export type ActivityItem = { kind: 'thinking'; since: number } | { kind: 'toolcall'; toolName: string; id?: string; bytes: number };
type ActivityEvent = Extract<Event, { type: 'activity' }>;

/**
 * Kept out of SessionView's state as the streamed reply is (SessionMessage.tsx StreamedReply): a call's size frames
 * render only the at-work line.
 */
export class TurnActivity {
  private readonly items = new Map<number, ActivityItem>();
  private readonly listeners = new Set<() => void>();
  retry?: { attempt: number; maxAttempts: number };

  /** The part the model writes now: the last one that started and has not ended. */
  get current(): ActivityItem | undefined {
    return [...this.items.values()].at(-1);
  }

  /** Each one's content index and size so far. */
  get calls(): [index: number, bytes: number][] {
    return [...this.items].flatMap(([index, item]) => item.kind === 'toolcall' ? [[index, item.bytes] as [number, number]] : []);
  }

  set(event: ActivityEvent, now = Date.now()) {
    const held = this.items.get(event.index);
    this.items.set(event.index, event.kind === 'thinking'
      ? { kind: 'thinking', since: held?.kind === 'thinking' ? held.since : now }
      : { kind: 'toolcall', toolName: event.toolName, ...(event.id ? { id: event.id } : {}), bytes: event.bytes });
    this.changed();
  }

  end(index: number) {
    if (this.items.delete(index)) this.changed();
  }

  /** Whatever part wrote the call's arguments is done: its end may come after the call's start. */
  endCall(id: string) {
    let ended = false;
    for (const [index, item] of this.items) if (item.kind === 'toolcall' && item.id === id) ended = this.items.delete(index);
    if (ended) this.changed();
  }

  clear() {
    this.retrying(undefined);
    this.restart();
  }

  restart() {
    if (!this.items.size) return;
    this.items.clear();
    this.changed();
  }

  retrying(retry: TurnActivity['retry']) {
    if (retry === this.retry) return;
    this.retry = retry;
    this.changed();
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed() {
    for (const listener of this.listeners) listener();
  }
}

export const atWork = <span className="session-working-dots" aria-hidden="true"><i /><i /><i /></span>;

const slowAfterMs = 20_000;

export type RunningCall = { label: string; startedAt?: number };

/** The changing count is not announced, only the line: its detail is hidden from screen readers. */
export function WorkingLine({ activity, working, waitingSince, call, replying = false }:
  { activity?: TurnActivity; working: boolean; waitingSince?: number; call?: RunningCall; replying?: boolean }) {
  const [writing, setItem] = useState(activity?.current);
  const [retry, setRetry] = useState(activity?.retry);
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (!activity) return;
    const read = () => { setItem(activity.current); setRetry(activity.retry); };
    read();
    return activity.subscribe(read);
  }, [activity]);
  // What the failed call was writing is over.
  const item = retry ? undefined : writing;
  const thinking = item?.kind === 'thinking';
  const active = !item && !retry ? call : undefined;
  const waiting = !item && !retry && !active && !replying && working && waitingSince !== undefined;
  const timed = Boolean(active?.startedAt !== undefined);
  useEffect(() => {
    if (!thinking && !waiting && !timed) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [thinking, waiting, timed, active?.startedAt]);
  if (!working) return null;
  // Read now: a line mounted long before the wait began has an old `now` until its timer's first tick.
  const clock = Math.max(now, Date.now());
  const waited = waiting ? Math.max(0, Math.floor((clock - waitingSince!) / 1_000)) : 0;
  const label = waiting ? waited * 1_000 >= slowAfterMs ? '模型响应较慢，仍在等待…' : '已送达，等待模型…'
    : retry ? `服务出错，正在重试（第 ${retry.attempt} 次，共 ${retry.maxAttempts} 次）`
    : item ? item.kind === 'thinking' ? '思考中' : `正在写 ${item.toolName} 参数`
    : active ? active.label : replying ? '正在回复' : '正在处理';
  const seconds = item?.kind === 'thinking' ? Math.floor((clock - item.since) / 1_000) : 0;
  const detail = waiting ? `${waited} 秒` : item?.kind === 'thinking' ? seconds >= 1 ? `${seconds} 秒` : ''
    : item && item.bytes > 0 ? formatBytes(item.bytes)
    : active?.startedAt !== undefined ? formatDuration(clock - active.startedAt) : '';
  return <div className="session-working" role="status" data-activity={item?.kind ?? (retry ? 'retry' : active?.startedAt !== undefined ? 'call' : replying ? 'reply' : waiting ? 'waiting' : undefined)}>
    <span title={label}>{label}</span>
    {detail && <><span className="session-working-sep" aria-hidden="true"> · </span><span className="session-working-detail" aria-hidden="true">{detail}</span></>}
    {atWork}
  </div>;
}
