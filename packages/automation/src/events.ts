import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  EVENT_DATA_MAX_BYTES,
  EVENT_TOPIC_MAX_LENGTH,
  normalizeEventTopic,
  type AutomationEvent,
  type AutomationTrialEvent,
  type EventDelivery,
  type EventMode,
  type EventSendResult,
  type EventSource,
} from '@polyforge/contract';
import { appendRow, PfError, readRows, writeFileAtomic } from '@polyforge/kernel';

export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEDUP_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const DAILY_PRUNE_MS = 24 * 60 * 60 * 1000;

export type EventTarget = {
  listenerId: string;
  agentId: string;
};

export type TrialEventNotice = AutomationTrialEvent & {
  mode: 'trial' | 'draft';
  runId?: string;
  sessionId?: string;
};

export type SendEventInput = {
  topic?: string;
  id: string;
  title: string;
  data?: unknown;
  mode?: EventMode;
  source?: EventSource;
  automationId?: string;
  runId?: string;
  sessionId?: string;
  at?: number;
};

export type FailureUpdate = {
  error: string;
  nextRetryAt?: number;
  notifiedFailed?: boolean;
  clearSession?: boolean;
};

export type PendingDelivery = {
  event: AutomationEvent;
  delivery: EventDelivery;
};

export type EventStoreHooks = {
  listenersFor?: (topic: string) => readonly EventTarget[];
  onLiveEvent?: (event: AutomationEvent) => void;
  onTrialEvent?: (event: TrialEventNotice) => void;
  now?: () => number;
};

type StoredEvent = Omit<AutomationEvent, 'deliveries'>;
type EventRow = { op: 'event'; event: StoredEvent; listeners: EventTarget[] };
type SeenRow = { op: 'seen'; topic: string; id: string; at: number };
type AssignRow = { op: 'assign'; eventId: string; listenerId: string; sessionId: string; at: number };
type ConsumeRow = { op: 'consume'; eventId: string; listenerId: string; at: number; sessionId?: string };
type FailRow = {
  op: 'fail';
  eventId: string;
  listenerId: string;
  error: string;
  attempts: number;
  nextRetryAt?: number;
  notifiedFailed?: true;
  clearSession?: true;
};
type RetryRow = { op: 'retry'; eventId: string; listenerId: string; at: number };
type JournalRow = EventRow | SeenRow | AssignRow | ConsumeRow | FailRow | RetryRow;

const dedupKey = (topic: string, id: string) => `${topic}\0${id}`;

function badInput(detail: string): PfError {
  return new PfError('DAEMON-400', detail);
}

export function validateEventInput(input: {
  topic?: unknown;
  id?: unknown;
  title?: unknown;
  data?: unknown;
}): { topic: string; id: string; title: string; data?: unknown } {
  const topic = normalizeEventTopic(input.topic);
  if (!topic) {
    throw badInput(`topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
  }
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id || id.includes('\0')) {
    throw badInput('必须提供非空的事件 id。');
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) {
    throw badInput('必须提供非空的事件 title。');
  }
  if (input.data !== undefined) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(input.data);
    } catch {
      throw badInput('data 必须是有效的 JSON。');
    }
    if (serialized === undefined) {
      throw badInput('data 必须是有效的 JSON。');
    }
    if (Buffer.byteLength(serialized, 'utf8') > EVENT_DATA_MAX_BYTES) {
      throw badInput('data 最多 16 KB。');
    }
  }
  return { topic, id, title, ...(input.data !== undefined && { data: input.data }) };
}

function applyRow(
  events: Map<string, AutomationEvent>,
  seen: Map<string, number>,
  row: JournalRow,
): void {
  if (row.op === 'event') {
    const deliveries: EventDelivery[] = row.listeners.map(({ listenerId, agentId }) => ({
      listenerId,
      agentId,
      status: 'pending',
      attempts: 0,
    }));
    const event: AutomationEvent = {
      ...row.event,
      ...(deliveries.length === 0 && { noListener: true }),
      deliveries,
    };
    events.set(event.eventId, event);
    const key = dedupKey(event.topic, event.id);
    const prev = seen.get(key) ?? 0;
    if (event.at > prev) seen.set(key, event.at);
    return;
  }
  if (row.op === 'seen') {
    const key = dedupKey(row.topic, row.id);
    const prev = seen.get(key) ?? 0;
    if (row.at > prev) seen.set(key, row.at);
    return;
  }
  const event = events.get(row.eventId);
  const delivery = event?.deliveries.find(item => item.listenerId === row.listenerId);
  if (!delivery) return;
  if (row.op === 'assign') {
    delivery.sessionId = row.sessionId;
    delivery.deliveredAt = row.at;
    delete delivery.lastError;
    delete delivery.nextRetryAt;
    return;
  }
  if (row.op === 'consume') {
    delivery.status = 'consumed';
    delivery.consumedAt = row.at;
    if (row.sessionId) delivery.sessionId = row.sessionId;
    delete delivery.lastError;
    delete delivery.nextRetryAt;
    delete delivery.notifiedFailed;
    return;
  }
  if (row.op === 'fail') {
    delivery.attempts = row.attempts;
    delivery.lastError = row.error;
    if (row.nextRetryAt !== undefined) delivery.nextRetryAt = row.nextRetryAt;
    else delete delivery.nextRetryAt;
    if (row.notifiedFailed) delivery.notifiedFailed = true;
    if (row.clearSession) delete delivery.sessionId;
    return;
  }
  delivery.attempts = 0;
  delete delivery.lastError;
  delete delivery.nextRetryAt;
  delete delivery.notifiedFailed;
  delete delivery.sessionId;
}

function compactRows(events: Map<string, AutomationEvent>, seen: Map<string, number>): JournalRow[] {
  const rows: JournalRow[] = [];
  const coveredSeen = new Map<string, number>();
  for (const event of events.values()) {
    const { deliveries, ...stored } = event;
    const listeners = deliveries.map(({ listenerId, agentId }) => ({ listenerId, agentId }));
    rows.push({ op: 'event', event: stored, listeners });
    const key = dedupKey(event.topic, event.id);
    coveredSeen.set(key, Math.max(coveredSeen.get(key) ?? 0, event.at));
    for (const delivery of deliveries) {
      if (delivery.sessionId) {
        rows.push({
          op: 'assign',
          eventId: event.eventId,
          listenerId: delivery.listenerId,
          sessionId: delivery.sessionId,
          at: delivery.deliveredAt ?? event.at,
        });
      }
      if (delivery.status === 'consumed') {
        rows.push({
          op: 'consume',
          eventId: event.eventId,
          listenerId: delivery.listenerId,
          at: delivery.consumedAt ?? event.at,
          ...(delivery.sessionId && { sessionId: delivery.sessionId }),
        });
      } else if (delivery.lastError !== undefined || delivery.attempts > 0 || delivery.notifiedFailed) {
        rows.push({
          op: 'fail',
          eventId: event.eventId,
          listenerId: delivery.listenerId,
          error: delivery.lastError ?? '',
          attempts: delivery.attempts,
          ...(delivery.nextRetryAt !== undefined && { nextRetryAt: delivery.nextRetryAt }),
          ...(delivery.notifiedFailed && { notifiedFailed: true }),
        });
      }
    }
  }
  for (const [key, at] of seen) {
    if ((coveredSeen.get(key) ?? 0) >= at) continue;
    const split = key.indexOf('\0');
    rows.push({ op: 'seen', topic: key.slice(0, split), id: key.slice(split + 1), at });
  }
  return rows;
}

export function createEventStore(state: string, hooks: EventStoreHooks = {}) {
  const file = join(state, 'events.jsonl');
  const nowOf = hooks.now ?? (() => Date.now());
  const events = new Map<string, AutomationEvent>();
  const seen = new Map<string, number>();
  let resolveListeners = hooks.listenersFor ?? (() => []);
  const liveListeners = new Set<(event: AutomationEvent) => void>();
  const trialListeners = new Set<(event: TrialEventNotice) => void>();
  if (hooks.onLiveEvent) liveListeners.add(hooks.onLiveEvent);
  if (hooks.onTrialEvent) trialListeners.add(hooks.onTrialEvent);

  mkdirSync(state, { recursive: true, mode: 0o700 });
  for (const row of readRows<JournalRow>(file)) {
    applyRow(events, seen, row);
  }

  function record(row: JournalRow): void {
    appendRow(file, row);
    applyRow(events, seen, row);
  }

  function isSeen(topic: string, id: string, at = nowOf()): boolean {
    const normalized = normalizeEventTopic(topic);
    if (!normalized) return false;
    const last = seen.get(dedupKey(normalized, id.trim()));
    return last !== undefined && at - last <= DEDUP_RETENTION_MS;
  }

  function send(input: SendEventInput): EventSendResult {
    const checked = validateEventInput(input);
    const mode: EventMode = input.mode ?? 'live';
    const at = input.at ?? nowOf();
    const alreadySeen = isSeen(checked.topic, checked.id, at);

    if (mode === 'trial' || mode === 'draft') {
      const notice: TrialEventNotice = {
        topic: checked.topic,
        id: checked.id,
        title: checked.title,
        ...(checked.data !== undefined && { data: structuredClone(checked.data) }),
        seen: alreadySeen,
        at,
        mode,
        ...(input.runId && { runId: input.runId }),
        ...(input.sessionId && { sessionId: input.sessionId }),
      };
      for (const listener of trialListeners) listener(notice);
      return { ok: true, topic: checked.topic, id: checked.id, deduped: alreadySeen, mode };
    }

    if (alreadySeen) {
      record({ op: 'seen', topic: checked.topic, id: checked.id, at });
      return { ok: true, topic: checked.topic, id: checked.id, deduped: true, mode: 'live' };
    }

    const targets = resolveListeners(checked.topic).map(({ listenerId, agentId }) => ({ listenerId, agentId }));
    const eventId = `evt_${randomUUID()}`;
    const stored: StoredEvent = {
      eventId,
      topic: checked.topic,
      id: checked.id,
      title: checked.title,
      ...(checked.data !== undefined && { data: structuredClone(checked.data) }),
      at,
      source: input.source ?? 'cli',
      ...(input.automationId && { automationId: input.automationId }),
      ...(input.runId && { runId: input.runId }),
      ...(input.sessionId && { sessionId: input.sessionId }),
      ...(targets.length === 0 && { noListener: true }),
    };
    record({ op: 'event', event: stored, listeners: targets });
    const created = structuredClone(events.get(eventId)!);
    for (const listener of liveListeners) listener(created);
    return {
      ok: true,
      eventId,
      topic: checked.topic,
      id: checked.id,
      deduped: false,
      mode: 'live',
      ...(targets.length === 0 && { noListener: true }),
    };
  }

  function markSeen(entries: readonly { topic?: string; id: string }[], at = nowOf()): number {
    let count = 0;
    for (const entry of entries) {
      const topic = normalizeEventTopic(entry.topic);
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!topic || !id || id.includes('\0')) continue;
      record({ op: 'seen', topic, id, at });
      count++;
    }
    return count;
  }

  function findPendingDelivery(eventId: string, listenerId: string): EventDelivery | undefined {
    const delivery = events.get(eventId)?.deliveries.find(item => item.listenerId === listenerId);
    if (!delivery || delivery.status !== 'pending') return undefined;
    return delivery;
  }

  function assignSession(eventId: string, listenerId: string, sessionId: string, at = nowOf()): boolean {
    if (!findPendingDelivery(eventId, listenerId)) return false;
    record({ op: 'assign', eventId, listenerId, sessionId, at });
    return true;
  }

  function markConsumed(
    eventId: string,
    listenerId: string,
    options: { sessionId?: string; at?: number } = {},
  ): boolean {
    if (!findPendingDelivery(eventId, listenerId)) return false;
    record({
      op: 'consume',
      eventId,
      listenerId,
      at: options.at ?? nowOf(),
      ...(options.sessionId && { sessionId: options.sessionId }),
    });
    return true;
  }

  function recordFailure(eventId: string, listenerId: string, update: FailureUpdate): boolean {
    const delivery = findPendingDelivery(eventId, listenerId);
    if (!delivery) return false;
    record({
      op: 'fail',
      eventId,
      listenerId,
      error: update.error,
      attempts: delivery.attempts + 1,
      ...(update.nextRetryAt !== undefined && { nextRetryAt: update.nextRetryAt }),
      ...(update.notifiedFailed && { notifiedFailed: true }),
      ...(update.clearSession && { clearSession: true }),
    });
    return true;
  }

  function retryDelivery(eventId: string, listenerId: string, at = nowOf()): boolean {
    if (!findPendingDelivery(eventId, listenerId)) return false;
    record({ op: 'retry', eventId, listenerId, at });
    return true;
  }

  function isReady(delivery: EventDelivery, readyAt?: number): boolean {
    if (readyAt === undefined) return true;
    if (delivery.notifiedFailed) return false;
    return delivery.nextRetryAt === undefined || delivery.nextRetryAt <= readyAt;
  }

  function collectPending(filterListener?: string, readyAt?: number): PendingDelivery[] {
    const rows: PendingDelivery[] = [];
    for (const event of events.values()) {
      for (const delivery of event.deliveries) {
        if (delivery.status !== 'pending') continue;
        if (filterListener !== undefined && delivery.listenerId !== filterListener) continue;
        if (!isReady(delivery, readyAt)) continue;
        rows.push({ event: structuredClone(event), delivery: structuredClone(delivery) });
      }
    }
    return rows.sort((a, b) => a.event.at - b.event.at);
  }

  function list(filter: { topic?: string; automationId?: string; limit?: number } = {}): AutomationEvent[] {
    let rows = [...events.values()];
    if (filter.topic !== undefined) rows = rows.filter(event => event.topic === filter.topic);
    if (filter.automationId !== undefined) rows = rows.filter(event => event.automationId === filter.automationId);
    rows.sort((a, b) => b.at - a.at);
    if (filter.limit !== undefined && filter.limit >= 0) rows = rows.slice(0, filter.limit);
    return rows.map(event => structuredClone(event));
  }

  function prune(now = nowOf()): { prunedEvents: number; prunedSeen: number } {
    let prunedEvents = 0;
    let prunedSeen = 0;
    for (const [id, event] of events) {
      if (now - event.at > EVENT_RETENTION_MS) {
        events.delete(id);
        prunedEvents++;
      }
    }
    for (const [key, lastSeenAt] of seen) {
      if (now - lastSeenAt > DEDUP_RETENTION_MS) {
        seen.delete(key);
        prunedSeen++;
      }
    }
    const lines = compactRows(events, seen).map(row => `${JSON.stringify(row)}\n`).join('');
    writeFileAtomic(file, lines);
    return { prunedEvents, prunedSeen };
  }

  function startDailyPrune(intervalMs = DAILY_PRUNE_MS): () => void {
    const timer = setInterval(() => {
      try {
        prune();
      } catch {}
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  return {
    send,
    isSeen,
    markSeen,
    get: (eventId: string) => {
      const event = events.get(eventId);
      return event ? structuredClone(event) : undefined;
    },
    list,
    pendingFor: (listenerId: string, options?: { readyAt?: number }) =>
      collectPending(listenerId, options?.readyAt),
    allPending: (options?: { readyAt?: number }) => collectPending(undefined, options?.readyAt),
    assignSession,
    markConsumed,
    recordFailure,
    retryDelivery,
    prune,
    startDailyPrune,
    setListenersFor(fn: (topic: string) => readonly EventTarget[]) {
      resolveListeners = fn;
    },
    onLiveEvent(fn: (event: AutomationEvent) => void): () => void {
      liveListeners.add(fn);
      return () => {
        liveListeners.delete(fn);
      };
    },
    onTrialEvent(fn: (event: TrialEventNotice) => void): () => void {
      trialListeners.add(fn);
      return () => {
        trialListeners.delete(fn);
      };
    },
  };
}

export type EventStore = ReturnType<typeof createEventStore>;
