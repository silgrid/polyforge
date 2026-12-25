import { useEffect, useLayoutEffect, useState } from 'react';
import type { Event } from '@polyforge/contract';
import { formatBytes } from '../kit/format.ts';

/** A part of the reply that shows no text while the model writes it (contract.ts `activity`). */
export type ActivityItem = { kind: 'thinking'; since: number } | { kind: 'toolcall'; toolName: string; id?: string; bytes: number };
type ActivityEvent = Extract<Event, { type: 'activity' }>;

/**
 * What the turn's reply is at while it shows no text — thinking, or writing a call's arguments — kept out of SessionView's
 * state as the streamed reply is (SessionMessage.tsx StreamedReply): a call's size frames render only the at-work line.
 */
export class TurnActivity {
  private readonly items = new Map<number, ActivityItem>();
  private readonly listeners = new Set<() => void>();
  /** The retry of the model call that failed, until the model writes again. */
  retry?: { attempt: number; maxAttempts: number };

  /** The part the model writes now: the last one that started and has not ended. */
  get current(): ActivityItem | undefined {
    return [...this.items.values()].at(-1);
  }

  /** The calls whose arguments are being written: each one's content index and its size so far. */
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

  /** A call started running: whatever part wrote its arguments is done (its end may come after its start). */
  endCall(id: string) {
    let ended = false;
    for (const [index, item] of this.items) if (item.kind === 'toolcall' && item.id === id) ended = this.items.delete(index);
    if (ended) this.changed();
  }

  /** The turn ended, or the view joined it again: nothing is being written that the view knows of. */
  clear() {
    this.retrying(undefined);
    this.restart();
  }

  /** The turn started, or its model is called again: nothing is written yet. */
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

// How long the model may stay silent after the host took a prompt before the line says it is slow (still waited for).
const slowAfterMs = 20_000;

/**
 * The turn's at-work line: what the reply is at — 「思考中 · 12 秒」, 「正在写 Write 参数 · 8.4 KB」 — or, with nothing of
 * that while the turn is `working` (SessionTools), 「已送达，等待模型… · 3 秒」 from `waitingSince` (the host took the
 * prompt, the model has written nothing yet; past slowAfterMs 「模型响应较慢，仍在等待…」), else 「正在处理」. The changing
 * count is not announced, only the line. While a failed call is made again, that alone: 「服务出错，正在重试（第 2 次，共 3 次）」.
 */
export function WorkingLine({ activity, working, waitingSince }: { activity?: TurnActivity; working: boolean; waitingSince?: number }) {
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
  const waiting = !item && !retry && working && waitingSince !== undefined;
  useEffect(() => {
    if (!thinking && !waiting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [thinking, waiting]);
  if (!item && !retry && !working) return null;
  // Read now: a line mounted long before the wait began has an old `now` until its timer's first tick.
  const waited = waiting ? Math.max(0, Math.floor((Math.max(now, Date.now()) - waitingSince!) / 1_000)) : 0;
  const label = waiting ? waited * 1_000 >= slowAfterMs ? '模型响应较慢，仍在等待…' : '已送达，等待模型…'
    : retry ? `服务出错，正在重试（第 ${retry.attempt} 次，共 ${retry.maxAttempts} 次）` : !item ? '正在处理' : item.kind === 'thinking' ? '思考中' : `正在写 ${item.toolName} 参数`;
  const seconds = item?.kind === 'thinking' ? Math.floor((now - item.since) / 1_000) : 0;
  const detail = waiting ? `${waited} 秒` : item?.kind === 'thinking' ? seconds >= 1 ? `${seconds} 秒` : ''
    : item && item.bytes > 0 ? formatBytes(item.bytes) : '';
  return <div className="session-working" role="status" data-activity={item?.kind ?? (retry ? 'retry' : waiting ? 'waiting' : undefined)}>
    <span>{label}</span>
    {detail && <span className="session-working-detail" aria-hidden="true">{detail}</span>}
    {atWork}
  </div>;
}
