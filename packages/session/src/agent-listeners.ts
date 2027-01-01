import {
  eventLetterText,
  eventSendId,
  type AgentListener,
  type AutomationEvent,
  type EventDelivery,
} from '@polyforge/contract';
import { createPollingLoop, logAgentError, reasonOf } from './agent-delivery.ts';
import {
  createListenerStore,
  type AgentListenersOptions,
  type EventDeliveryStore,
  type EventPendingDelivery,
  type ListenerFailureNotice,
  type ListenerHooks,
  type ListenerTurnHandle,
  type SessionListenerOptions,
} from './agent-listeners-store.ts';
import { classifyFailureReason } from './turn-record.ts';

export type {
  AgentListenersOptions,
  EventDeliveryStore,
  EventPendingDelivery,
  ListenerFailureNotice,
  ListenerHooks,
  ListenerTurnHandle,
  SessionListenerOptions,
};

type Flight = {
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

type FailureInput = {
  event: AutomationEvent;
  delivery: EventDelivery;
  listener: AgentListener;
  sessionId?: string;
  deleteEmpty: boolean;
  error: string;
  overrideNextRetryAt?: number;
};

type SettleInput = {
  flight: Flight;
  event: AutomationEvent;
  delivery: EventDelivery;
  listener: AgentListener;
  sessionId: string;
  admitted: Extract<ListenerTurnHandle, { outcome: 'accepted' }>;
};

const defaultMaxConcurrent = 3;
const defaultCheckIntervalMs = 10_000;
const defaultRetryDelaysMs = [60_000, 5 * 60_000, 30 * 60_000] as const;

const flightKey = (eventId: string, listenerId: string) => `${eventId}\0${listenerId}`;

function isPreWorkFailureReason(error?: string, resetsAt?: number): boolean {
  const reason = classifyFailureReason(error, resetsAt);
  return reason === 'signin' || reason === 'quota' || reason === 'rate';
}

export function createAgentListeners(
  state: string,
  hooks: ListenerHooks,
  options: AgentListenersOptions = {},
) {
  const nowOf = options.now ?? (() => Date.now());
  const maxConcurrent = options.maxConcurrent ?? defaultMaxConcurrent;
  const retryDelaysMs = options.retryDelaysMs ?? defaultRetryDelaysMs;
  const events = options.events;
  const store = createListenerStore(state, hooks, events);
  const inFlight = new Map<string, Flight>();
  const waiters = new Map<string, () => void>();
  const waitingDutyAgents = new Set<string>();
  let retryTimer: NodeJS.Timeout | undefined;
  let drainImmediate: NodeJS.Immediate | undefined;
  let unsubLive: (() => void) | undefined;

  const logError = (error: unknown) => logAgentError('agent-listeners', error);

  function scheduleDrain(): void {
    if (loop.isStopped() || drainImmediate) return;
    drainImmediate = setImmediate(() => {
      drainImmediate = undefined;
      if (!loop.isStopped()) void drain().catch(logError);
    });
    drainImmediate.unref();
  }

  function watchSession(sessionId: string, dutyAgentId?: string): void {
    if (dutyAgentId) waitingDutyAgents.add(dutyAgentId);
    if (waiters.has(sessionId) || loop.isStopped()) return;
    const unsub = hooks.onAvailable(sessionId, () => {
      const off = waiters.get(sessionId);
      if (off) {
        waiters.delete(sessionId);
        off();
      }
      if (dutyAgentId) waitingDutyAgents.delete(dutyAgentId);
      scheduleDrain();
    });
    waiters.set(sessionId, unsub);
  }

  function scheduleNextRetry(now: number): void {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (!events || loop.isStopped()) return;
    let earliest: number | undefined;
    for (const { delivery } of events.allPending()) {
      if (delivery.notifiedFailed || delivery.nextRetryAt === undefined || delivery.nextRetryAt <= now) continue;
      if (earliest === undefined || delivery.nextRetryAt < earliest) earliest = delivery.nextRetryAt;
    }
    if (earliest === undefined) return;
    const delayMs = Math.max(1, Math.min(earliest - now, 2 ** 31 - 1));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!loop.isStopped()) void drain().catch(logError);
    }, delayMs);
    retryTimer.unref();
  }

  function activeSessionsFor(agentId: string): string[] {
    const ids = new Set<string>(hooks.busyEventSessions(agentId));
    for (const flight of inFlight.values()) {
      if (flight.agentId === agentId) ids.add(flight.sessionId ?? flight.key);
    }
    return [...ids];
  }

  async function recordPreWorkFailure(input: FailureInput): Promise<boolean> {
    const { event, delivery, listener, sessionId, deleteEmpty, error, overrideNextRetryAt } = input;
    if (deleteEmpty && sessionId) {
      await hooks.deleteSession(sessionId).catch(logError);
    }
    if (!events || loop.isStopped()) return false;
    const now = nowOf();
    const delayMs = retryDelaysMs[delivery.attempts];
    if (overrideNextRetryAt !== undefined) {
      const ok = events.recordFailure(event.eventId, listener.id, {
        error,
        nextRetryAt: overrideNextRetryAt,
        clearSession: true,
      });
      scheduleNextRetry(now);
      hooks.onChange?.();
      return ok;
    }
    if (delayMs !== undefined) {
      const ok = events.recordFailure(event.eventId, listener.id, {
        error,
        nextRetryAt: now + delayMs,
        clearSession: true,
      });
      scheduleNextRetry(now);
      hooks.onChange?.();
      return ok;
    }
    const ok = events.recordFailure(event.eventId, listener.id, {
      error,
      notifiedFailed: true,
      clearSession: true,
    });
    hooks.notifyFailed?.({
      event,
      listener,
      agentId: delivery.agentId,
      agentName: hooks.agent(delivery.agentId)?.name,
      error,
    });
    hooks.onChange?.();
    return ok;
  }

  async function resolveTargetSession(
    event: AutomationEvent,
    delivery: EventDelivery,
    listener: AgentListener,
    sendId: string,
  ): Promise<{ sessionId: string; onDuty: boolean } | 'consumed' | undefined> {
    if (delivery.sessionId) {
      const state = hooks.sessionState(delivery.sessionId);
      if (hooks.echoed(delivery.sessionId, sendId)) {
        events!.markConsumed(event.eventId, listener.id, { sessionId: state.id, at: nowOf() });
        hooks.onChange?.();
        return 'consumed';
      }
      if (state.exists && !state.archived) {
        if (state.id !== delivery.sessionId) {
          events!.assignSession(event.eventId, listener.id, state.id, nowOf());
        }
        return { sessionId: state.id, onDuty: hooks.agent(delivery.agentId)?.onDuty === true };
      }
    }
    const opened = await hooks.open({
      agent: delivery.agentId,
      workspace: listener.workspace,
      project: listener.project,
      event: listener.id,
    });
    if (loop.isStopped()) return undefined;
    events!.assignSession(event.eventId, listener.id, opened.sessionId, nowOf());
    hooks.onChange?.();
    return opened;
  }

  function handleTurnEvent(flight: Flight, row: Record<string, unknown>): void {
    if (row.type === 'tool_execution_start') {
      flight.hasTool = true;
      if (!flight.consumed && events) {
        flight.consumed = true;
        const sid = flight.sessionId ? hooks.sessionState(flight.sessionId).id : undefined;
        events.markConsumed(flight.eventId, flight.listenerId, { ...(sid && { sessionId: sid }), at: nowOf() });
        hooks.onChange?.();
      }
      return;
    }
    if (row.type === 'prompt_error') {
      if (typeof row.errorMessage === 'string') flight.turnError = row.errorMessage;
      if (typeof row.resetsAt === 'number') flight.turnResetsAt = row.resetsAt;
    }
  }

  async function settleTurn(input: SettleInput): Promise<void> {
    const { flight, event, delivery, listener, sessionId, admitted } = input;
    const [subRes, doneRes] = await Promise.allSettled([admitted.submitted, admitted.done]);
    flight.unsubscribe?.();
    flight.unsubscribe = undefined;
    if (loop.isStopped() || !events || flight.consumed) return;

    const submissionFailed = subRes.status === 'rejected';
    const doneFailed = doneRes.status === 'rejected';
    const caught = submissionFailed ? subRes.reason : doneFailed ? doneRes.reason : undefined;

    if (submissionFailed || doneFailed || flight.turnError !== undefined) {
      const error = flight.turnError ?? reasonOf(caught);
      if (submissionFailed || isPreWorkFailureReason(error, flight.turnResetsAt)) {
        const overrideNextRetryAt = flight.onDuty && flight.turnResetsAt !== undefined && flight.turnResetsAt > nowOf()
          ? flight.turnResetsAt
          : undefined;
        await recordPreWorkFailure({
          event,
          delivery,
          listener,
          sessionId,
          deleteEmpty: !flight.onDuty,
          error,
          overrideNextRetryAt,
        });
        return;
      }
    }
    flight.consumed = true;
    events.markConsumed(event.eventId, listener.id, { sessionId: hooks.sessionState(sessionId).id, at: nowOf() });
    hooks.onChange?.();
  }

  async function deliverOne(
    flight: Flight,
    event: AutomationEvent,
    delivery: EventDelivery,
    listener: AgentListener,
  ): Promise<void> {
    const sendId = eventSendId(event.eventId, listener.id);
    let deferred = false;
    let progressed = false;
    try {
      const target = await resolveTargetSession(event, delivery, listener, sendId);
      if (!target || loop.isStopped()) return;
      if (target === 'consumed') {
        progressed = true;
        return;
      }

      flight.sessionId = target.sessionId;
      flight.onDuty = target.onDuty;

      if (hooks.echoed(target.sessionId, sendId)) {
        events!.markConsumed(event.eventId, listener.id, { sessionId: target.sessionId, at: nowOf() });
        hooks.onChange?.();
        progressed = true;
        return;
      }

      const text = eventLetterText(event, listener);
      const onRow = (row: Record<string, unknown>) => handleTurnEvent(flight, row);
      const admitted = hooks.admitEvent(target.sessionId, text, sendId, onRow);
      if (admitted.outcome === 'deferred') {
        deferred = true;
        watchSession(target.sessionId, target.onDuty ? flight.agentId : undefined);
        return;
      }
      if (admitted.outcome === 'refused') {
        progressed = await recordPreWorkFailure({
          event,
          delivery,
          listener,
          sessionId: target.sessionId,
          deleteEmpty: !target.onDuty,
          error: admitted.detail,
        });
        return;
      }
      flight.unsubscribe = admitted.unsubscribe ?? admitted.subscribe?.(onRow);
      await settleTurn({ flight, event, delivery, listener, sessionId: target.sessionId, admitted });
      progressed = true;
    } catch (error) {
      if (!loop.isStopped()) {
        progressed = await recordPreWorkFailure({
          event,
          delivery,
          listener,
          sessionId: flight.sessionId,
          deleteEmpty: !flight.onDuty,
          error: reasonOf(error),
        });
      }
    } finally {
      flight.unsubscribe?.();
      inFlight.delete(flight.key);
      if (!deferred && progressed) scheduleDrain();
    }
  }

  function reconcileEchoed(pending: readonly EventPendingDelivery[], now: number): void {
    if (!events) return;
    for (const { event, delivery } of pending) {
      const key = flightKey(event.eventId, delivery.listenerId);
      if (inFlight.has(key) || !delivery.sessionId) continue;
      const sendId = eventSendId(event.eventId, delivery.listenerId);
      if (!hooks.echoed(delivery.sessionId, sendId)) continue;
      const currentId = hooks.sessionState(delivery.sessionId).id;
      events.markConsumed(event.eventId, delivery.listenerId, { sessionId: currentId, at: now });
      hooks.onChange?.();
    }
  }

  async function drain(now = nowOf()): Promise<void> {
    clearImmediate(drainImmediate);
    drainImmediate = undefined;
    if (!events || loop.isStopped()) return;
    reconcileEchoed(events.allPending({ readyAt: now }), now);
    for (const { event, delivery } of events.allPending({ readyAt: now })) {
      const key = flightKey(event.eventId, delivery.listenerId);
      if (inFlight.has(key)) continue;
      if (delivery.sessionId && waiters.has(delivery.sessionId)) continue;
      const found = store.find(delivery.listenerId);
      if (!found || !found.entry.on || found.listener.paused) continue;
      const agent = hooks.agent(delivery.agentId);
      if (!agent) continue;

      const onDuty = agent.onDuty === true;
      if (onDuty) {
        if (waitingDutyAgents.has(delivery.agentId)) continue;
        if ([...inFlight.values()].some(item => item.agentId === delivery.agentId)) continue;
      } else if (activeSessionsFor(delivery.agentId).length >= maxConcurrent) {
        for (const sid of hooks.busyEventSessions(delivery.agentId)) watchSession(sid);
        continue;
      }

      const flight: Flight = {
        key,
        eventId: event.eventId,
        listenerId: delivery.listenerId,
        agentId: delivery.agentId,
        onDuty,
        sessionId: delivery.sessionId,
        consumed: false,
        hasTool: false,
      };
      inFlight.set(key, flight);
      void deliverOne(flight, event, delivery, found.listener);
    }
    scheduleNextRetry(now);
  }

  function save(id: unknown, on: unknown, listeners: unknown): void {
    const enabled = store.save(id, on, listeners);
    if (enabled) scheduleDrain();
  }

  function retry(eventId: string, listenerId: string): boolean {
    if (!events) return false;
    const ok = events.retryDelivery(eventId, listenerId, nowOf());
    if (!ok) return false;
    hooks.onChange?.();
    scheduleDrain();
    return true;
  }

  if (events) {
    events.setListenersFor(store.listenersFor);
    unsubLive = events.onLiveEvent(() => scheduleDrain());
  }

  const loop = createPollingLoop({
    intervalMs: options.checkIntervalMs ?? defaultCheckIntervalMs,
    onTick: () => drain(),
    onError: logError,
  });

  function stop(): void {
    loop.stop();
    clearImmediate(drainImmediate);
    drainImmediate = undefined;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    unsubLive?.();
    unsubLive = undefined;
    for (const off of waiters.values()) off();
    waiters.clear();
    waitingDutyAgents.clear();
    for (const flight of inFlight.values()) flight.unsubscribe?.();
    inFlight.clear();
  }

  return {
    view: store.view,
    save,
    remove: store.remove,
    listenersFor: store.listenersFor,
    wordOf: store.wordOf,
    drain,
    retry,
    start: loop.start,
    stop,
  };
}
