import type { Bus, Cursor, Message } from '@polyforge/events';
import { HttpError, record } from './http.ts';

export function selection(topics: unknown, since: unknown) {
  if (!Array.isArray(topics) || !topics.length || !topics.every(t => typeof t === 'string' && t.trim())) {
    throw new HttpError(400, 'Expected topics.');
  }
  let cursor: Cursor | null = null;
  if (since != null) {
    const value = record(since);
    if (!value || typeof value.epoch !== 'string' || !value.epoch || typeof value.seq !== 'number' ||
        !Number.isSafeInteger(value.seq) || value.seq < 0) throw new HttpError(400, 'Expected an epoch and sequence.');
    cursor = { epoch: value.epoch, seq: value.seq };
  }
  return { topics: topics as string[], cursor };
}

export async function pollEvents(bus: Bus, query: URLSearchParams, signal?: AbortSignal): Promise<Message[]> {
  const since = query.get('since');
  const match = since?.match(/^([^:]+):(\d+)$/);
  if (since !== null && !match) throw new HttpError(400, 'Expected since=epoch:seq.');
  const { topics, cursor } = selection(query.get('topics')?.split(','), match && { epoch: match[1], seq: Number(match[2]) });
  const wait = /^(\d+)s$/.exec(query.get('wait') ?? '25s');
  if (!wait || Number(wait[1]) > 25) throw new HttpError(400, 'Expected wait between 0s and 25s.');
  if (signal?.aborted) return [];
  const messages: Message[] = [];
  const ready = Promise.withResolvers<void>();
  const stop = bus.subscribe(topics, cursor, message => {
    messages.push(message);
    ready.resolve();
  }, ready.reject);
  const timer = setTimeout(ready.resolve, Number(wait[1]) * 1000);
  const cancel = () => ready.resolve();
  signal?.addEventListener('abort', cancel);
  try {
    // Replay drains synchronously before this continuation, including any changes during a reset.
    await ready.promise;
    return messages;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    stop();
  }
}
