import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  EVENT_TOPIC_MAX_LENGTH,
  eventSendId,
  isValidEventTopic,
  object as record,
  parseEventSendId,
  type AgentListener,
  type AgentListenerPending,
  type AgentListenerRow,
  type AgentListeners,
  type AutomationEvent,
  type EventDelivery,
  type TurnWord,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { persistSavedJson, readSavedJson, type AgentSessionState } from './agent-delivery.ts';
import { liaisonAgent } from './liaison-agent.ts';
import { validId } from './store.ts';
import { classifyFailureReason } from './turn-record.ts';

export type StoredListenerEntry = { on: boolean; listeners: AgentListener[] };
export type SavedListeners = Record<string, StoredListenerEntry>;

export type EventPendingDelivery = {
  event: AutomationEvent;
  delivery: EventDelivery;
};

export type ListenerFlight = {
  key: string;
  eventId: string;
  listenerId: string;
  agentId: string;
  onDuty: boolean;
  sessionId?: string;
  consumed: boolean;
  hasTool: boolean;
  turnError?: string;
  turnResetsAt?: number;
  unsubscribe?: () => void;
};

export type ListenerFailureInput = {
  event: AutomationEvent;
  delivery: EventDelivery;
  listener: AgentListener;
  sessionId?: string;
  sendId: string;
  error: string;
  overrideNextRetryAt?: number;
};

export type ListenerSettleInput = {
  flight: ListenerFlight;
  event: AutomationEvent;
  delivery: EventDelivery;
  listener: AgentListener;
  sessionId: string;
  sendId: string;
  admitted: Extract<ListenerTurnHandle, { outcome: 'accepted' }>;
};

export const listenerFlightKey = (eventId: string, listenerId: string) => `${eventId}\0${listenerId}`;

export function deliveryAttemptTag(delivery: Pick<EventDelivery, 'attempts' | 'retryRound'>): string {
  return `${(delivery.retryRound ?? 0) + 1}-${delivery.attempts + 1}`;
}

export function deliverySendId(
  eventId: string,
  delivery: Pick<EventDelivery, 'listenerId' | 'attempts' | 'retryRound'>,
): string {
  return eventSendId(eventId, delivery.listenerId, deliveryAttemptTag(delivery));
}

export function isPreWorkFailureReason(error?: string, resetsAt?: number): boolean {
  const reason = classifyFailureReason(error, resetsAt);
  return reason === 'signin' || reason === 'quota' || reason === 'rate';
}

export type EventDeliveryStore = {
  setListenersFor(fn: (topic: string) => readonly { listenerId: string; agentId: string }[]): void;
  onLiveEvent(fn: (event: AutomationEvent) => void): () => void;
  get?(eventId: string): AutomationEvent | undefined;
  pendingFor(listenerId: string, options?: { readyAt?: number }): EventPendingDelivery[];
  allPending(options?: { readyAt?: number }): EventPendingDelivery[];
  assignSession(eventId: string, listenerId: string, sessionId: string, at?: number): boolean;
  markConsumed(eventId: string, listenerId: string, options?: { sessionId?: string; at?: number }): boolean;
  recordFailure(eventId: string, listenerId: string, update: {
    error: string;
    nextRetryAt?: number;
    notifiedFailed?: boolean;
    clearSession?: boolean;
  }): boolean;
  retryDelivery(eventId: string, listenerId: string, at?: number): boolean;
};

export type RetryDeliveryOutcome = 'ok' | 'not-found' | 'busy';

export type ListenerTurnHandle =
  | {
    outcome: 'accepted';
    submitted: Promise<void>;
    done: Promise<void>;
    unsubscribe?: () => void;
    subscribe?: (listener: (event: Record<string, unknown>) => void) => () => void;
  }
  | { outcome: 'deferred' }
  | { outcome: 'refused'; detail: string };

export type ListenerFailureNotice = {
  event: AutomationEvent;
  listener: AgentListener;
  agentId: string;
  agentName?: string;
  error: string;
  round: number;
};

export type ListenerHooks = {
  agent(id: string): { name?: string; onDuty?: boolean } | undefined;
  open(input: {
    agent: string;
    workspace: string;
    project?: string;
    event: string;
  }): Promise<{ sessionId: string; onDuty: boolean }>;
  admitEvent(
    sessionId: string,
    text: string,
    sendId: string,
    onEvent?: (event: Record<string, unknown>) => void,
  ): ListenerTurnHandle;
  onAvailable(sessionId: string, listener: () => void): () => void;
  echoed(sessionId: string, sendId: string): boolean;
  sessionState(sessionId: string): AgentSessionState;
  busyEventSessions(agentId: string): string[];
  deleteSession(sessionId: string, sendId?: string): Promise<void>;
  notifyFailed?(notice: ListenerFailureNotice): void;
  onChange?(): void;
};

export type AgentListenersOptions = {
  events?: EventDeliveryStore;
  now?: () => number;
  maxConcurrent?: number;
  retryDelaysMs?: readonly number[];
  checkIntervalMs?: number;
};

export type SessionListenerOptions = {
  events?: EventDeliveryStore;
  onDeliveryFailed?(notice: ListenerFailureNotice): void;
  options?: Omit<AgentListenersOptions, 'events'>;
};

function parseListener(raw: unknown): AgentListener {
  const row = record(raw);
  if (!row) throw failure(400, '监听格式不对。');
  const { id, topic, workspace, project, text, allowDispatch, paused } = row;
  if (!validId(id)) throw failure(400, '监听编号无效。');
  if (!isValidEventTopic(topic)) {
    throw failure(400, `topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
  }
  if (typeof workspace !== 'string' || !workspace) throw failure(400, '要选一个工作空间。');
  if (project !== undefined && typeof project !== 'string') throw failure(400, '项目名不对。');
  if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 2000) {
    throw failure(400, '要写明收到后做什么，最多 2000 个字。');
  }
  if (allowDispatch !== undefined && typeof allowDispatch !== 'boolean') {
    throw failure(400, '「允许直接派发」只能写 true 或 false。');
  }
  return {
    id,
    topic,
    workspace,
    ...(project !== undefined && { project }),
    text,
    ...(allowDispatch === true && { allowDispatch: true }),
    ...(paused === true && { paused: true }),
  };
}

function toPendingRow({ event, delivery }: EventPendingDelivery): AgentListenerPending {
  return {
    eventId: event.eventId,
    topic: event.topic,
    id: event.id,
    title: event.title,
    at: event.at,
    ...(delivery.sessionId && { sessionId: delivery.sessionId }),
    attempts: delivery.attempts,
    ...(delivery.lastError !== undefined && { lastError: delivery.lastError }),
    ...(delivery.nextRetryAt !== undefined && { nextRetryAt: delivery.nextRetryAt }),
    ...(delivery.notifiedFailed && { notifiedFailed: true as const }),
  };
}

export function createListenerStore(
  state: string,
  hooks: Pick<ListenerHooks, 'agent' | 'onChange'>,
  events?: EventDeliveryStore,
) {
  const file = join(state, 'agent-listeners.json');
  let saved: SavedListeners | undefined;

  function load(): SavedListeners {
    if (saved) return saved;
    return (saved = readSavedJson<SavedListeners>(file, `监听配置文件读不出来，没有改动它：${file}`));
  }

  function persist(data: SavedListeners): void {
    try {
      persistSavedJson(file, data, '无法保存事件监听。');
    } catch (error) {
      saved = undefined;
      throw error;
    }
    hooks.onChange?.();
  }

  function find(listenerId: string): { agentId: string; entry: StoredListenerEntry; listener: AgentListener } | undefined {
    for (const [agentId, entry] of Object.entries(load())) {
      const listener = entry.listeners.find(row => row.id === listenerId);
      if (listener) return { agentId, entry, listener };
    }
    return undefined;
  }

  function listenersFor(topic: string): { listenerId: string; agentId: string }[] {
    const targets: { listenerId: string; agentId: string }[] = [];
    for (const [agentId, entry] of Object.entries(load())) {
      if (!entry.on || agentId === liaisonAgent || !hooks.agent(agentId)) continue;
      for (const listener of entry.listeners) {
        if (!listener.paused && listener.topic === topic) {
          targets.push({ listenerId: listener.id, agentId });
        }
      }
    }
    return targets;
  }

  function wordOf(sendId?: string): TurnWord | undefined {
    const parsed = parseEventSendId(sendId);
    if (!parsed) return undefined;
    const found = find(parsed.listenerId);
    return found?.listener.allowDispatch === true ? 'own' : 'event';
  }

  function view(): Record<string, AgentListeners> {
    const result: Record<string, AgentListeners> = {};
    for (const [agentId, entry] of Object.entries(load())) {
      const rows: AgentListenerRow[] = entry.listeners.map(listener => {
        if (!events) return { ...listener };
        const pendingRows = events
          .pendingFor(listener.id)
          .filter(row => row.event.topic === listener.topic && row.delivery.agentId === agentId);
        const failed = pendingRows.filter(row => row.delivery.lastError !== undefined);
        const lastError = failed.at(-1)?.delivery.lastError;
        return {
          ...listener,
          ...(pendingRows.length > 0 && {
            pendingCount: pendingRows.length,
            pending: pendingRows.map(toPendingRow),
          }),
          ...(failed.length > 0 && { failedCount: failed.length }),
          ...(lastError !== undefined && { lastError }),
        };
      });
      result[agentId] = { on: entry.on, listeners: rows };
    }
    return result;
  }

  function save(id: unknown, on: unknown, listeners: unknown): boolean {
    if (typeof id !== 'string' || !hooks.agent(id)) throw failure(404, '这个智能体已经不在了。');
    if (id === liaisonAgent) throw failure(409, '联络员不能设事件监听。');
    if (typeof on !== 'boolean') throw failure(400, '事件监听开关只能写 true 或 false。');
    if (!Array.isArray(listeners)) throw failure(400, '监听列表格式不对。');
    const parsed = listeners.map(parseListener);
    if (new Set(parsed.map(row => row.id)).size !== parsed.length) throw failure(400, '监听编号重复了。');
    if (new Set(parsed.map(row => row.topic)).size !== parsed.length) {
      throw failure(400, '同一个智能体对同一个 topic 只能有一条监听。');
    }

    const data = load();
    const prevListeners = data[id]?.listeners ?? [];
    const prevByTopic = new Map(prevListeners.map(row => [row.topic, row.id]));
    const prevIds = new Set(prevListeners.map(row => row.id));
    const otherIds = new Set(
      Object.entries(data)
        .filter(([agentId]) => agentId !== id)
        .flatMap(([, entry]) => entry.listeners.map(row => row.id)),
    );
    if (parsed.some(row => otherIds.has(row.id))) throw failure(400, '监听编号重复了。');

    const usedIds = new Set(otherIds);
    const nextListeners = parsed.map(row => {
      const keptId = prevByTopic.get(row.topic);
      if (keptId) {
        usedIds.add(keptId);
        return { ...row, id: keptId };
      }
      if (!usedIds.has(row.id) && !prevIds.has(row.id)) {
        usedIds.add(row.id);
        return row;
      }
      let fresh = randomUUID();
      while (usedIds.has(fresh) || prevIds.has(fresh)) fresh = randomUUID();
      usedIds.add(fresh);
      return { ...row, id: fresh };
    });

    if (!on && nextListeners.length === 0) delete data[id];
    else data[id] = { on, listeners: nextListeners };
    persist(data);
    return on;
  }

  function remove(agentId: string): void {
    const data = load();
    if (!Object.hasOwn(data, agentId)) return;
    delete data[agentId];
    persist(data);
  }

  return { find, listenersFor, wordOf, view, save, remove };
}
