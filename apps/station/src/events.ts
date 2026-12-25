import { topics, type Bus, type Cursor, type Message } from '@polyforge/events';
import type { Guard, Slots } from '@polyforge/execution';
import type { Sessions } from '@polyforge/session/service';
import { HttpError, record } from './http.ts';

/** Event kinds published on mailbox/<address>; msg.status carries delivery state changes, msg.done a round's mark. */
export const mailboxEventKinds = ['msg.received', 'msg.ack', 'msg.status', 'msg.done'] as const;
export type MailboxEventKind = (typeof mailboxEventKinds)[number];

export function bindEventSources(bus: Bus, sources: {
  guard(hub: string): Guard;
  slots: Slots;
  sessions: Sessions;
  principal: Parameters<Sessions['history']>[0];
}) {
  bus.snapshotOf('run', async topic => {
    const [, hub, wi] = topic.split('/');
    return sources.guard(hub).get(wi);
  });
  bus.snapshotOf('session', async topic => sources.sessions.history(sources.principal, { id: topic.slice('session/'.length) }));
  bus.snapshotOf('host', async () => sources.slots.snapshot());
  return {
    submitted(hub: string, project: string, wi: string) {
      return bus.publish(topics.wi(hub, project), 'wi.submitted', { hub, project, wi });
    },
    closed(hub: string, project: string, wi: string) {
      return bus.publish(topics.wi(hub, project), 'wi.closed', { hub, project, wi });
    },
    progress(hub: string, wi: string, data: unknown) {
      return bus.publish(topics.run(hub, wi), 'step.progress', data);
    },
  };
}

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
