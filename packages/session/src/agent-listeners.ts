import {
  eventLetterText,
  eventSendId,
  parseEventSendId,
  readLetter,
  type AgentListener,
  type AutomationEvent,
  type EventDelivery,
} from '@polyforge/contract';
import { createPollingLoop, logAgentError, reasonOf } from './agent-delivery.ts';
import {
  createListenerStore,
  deliveryAttemptTag,
  deliverySendId,
  isPreWorkFailureReason,
  listenerFlightKey,
  type AgentListenersOptions,
  type EventDeliveryStore,
  type EventPendingDelivery,
  type ListenerFailureInput,
  type ListenerFailureNotice,
  type ListenerFlight,
  type ListenerHooks,
  type ListenerSettleInput,
  type ListenerTurnHandle,
  type RetryDeliveryOutcome,
  type SessionListenerOptions,
} from './agent-listeners-store.ts';

export type {
  AgentListenersOptions,
  EventDeliveryStore,
  EventPendingDelivery,
  ListenerFailureNotice,
  ListenerHooks,
  ListenerTurnHandle,
  RetryDeliveryOutcome,
  SessionListenerOptions,
};

const defaultMaxConcurrent = 3;
const defaultCheckIntervalMs = 10_000;
const defaultRetryDelaysMs = [60_000, 5 * 60_000, 30 * 60_000] as const;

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
  const inFlight = new Map<string, ListenerFlight>();
  const waiters = new Map<string, { off: () => void; dutyAgents: Set<string> }>();
  const waitingDutyAgents = new Set<string>();
  let retryTimer: NodeJS.Timeout | undefined;
  let retryTimerAt: number | undefined;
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
    if (loop.isStopped()) return;
    if (dutyAgentId) waitingDutyAgents.add(dutyAgentId);
    const existing = waiters.get(sessionId);
    if (existing) {
      if (dutyAgentId) existing.dutyAgents.add(dutyAgentId);
      return;
    }
    const entry = { off: () => {}, dutyAgents: new Set<string>(dutyAgentId ? [dutyAgentId] : []) };
    waiters.set(sessionId, entry);
    entry.off = hooks.onAvailable(sessionId, () => {
      const current = waiters.get(sessionId);
      if (current) {
        waiters.delete(sessionId);
        current.off();
        for (const agentId of current.dutyAgents) waitingDutyAgents.delete(agentId);
      }
      scheduleDrain();
    });
  }

  function resetRetryTimer(now: number, targetAt: number | undefined): void {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    retryTimerAt = undefined;
    if (!events || loop.isStopped() || targetAt === undefined || targetAt <= now) return;
    const delayMs = Math.max(1, Math.min(targetAt - now, 2 ** 31 - 1));
    retryTimerAt = targetAt;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryTimerAt = undefined;
      if (!loop.isStopped()) void drain().catch(logError);
    }, delayMs);
    retryTimer.unref();
  }

  function armEarlierRetryTimer(now: number, targetAt: number): void {
    if (targetAt <= now) return;
    if (retryTimerAt === undefined || targetAt < retryTimerAt) {
      resetRetryTimer(now, targetAt);
    }
  }

  function activeSessionsFor(agentId: string): string[] {
    const ids = new Set<string>(hooks.busyEventSessions(agentId));
    for (const flight of inFlight.values()) {
      if (flight.agentId === agentId) ids.add(flight.sessionId ?? flight.key);
    }
    return [...ids];
  }

  async function recordPreWorkFailure(input: ListenerFailureInput): Promise<boolean> {
    const { event, delivery, listener, sessionId, sendId, error, overrideNextRetryAt } = input;
    if (sessionId) {
      await hooks.deleteSession(sessionId, sendId).catch(logError);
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
      armEarlierRetryTimer(now, overrideNextRetryAt);
      hooks.onChange?.();
      return ok;
    }
    if (delayMs !== undefined) {
      const nextRetryAt = now + delayMs;
      const ok = events.recordFailure(event.eventId, listener.id, {
        error,
        nextRetryAt,
        clearSession: true,
      });
      armEarlierRetryTimer(now, nextRetryAt);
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
      round: (delivery.retryRound ?? 0) + 1,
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
    return { sessionId: opened.sessionId, onDuty: opened.onDuty };
  }

  function handleTurnEvent(flight: ListenerFlight, row: Record<string, unknown>): void {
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

  async function settleTurn(input: ListenerSettleInput): Promise<void> {
    const { flight, event, delivery, listener, sessionId, sendId, admitted } = input;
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
          sendId,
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
    flight: ListenerFlight,
    event: AutomationEvent,
    delivery: EventDelivery,
    listener: AgentListener,
  ): Promise<void> {
    const attemptTag = deliveryAttemptTag(delivery);
    const sendId = eventSendId(event.eventId, listener.id, attemptTag);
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

      const text = eventLetterText(event, listener, attemptTag);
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
          sendId,
          error: admitted.detail,
        });
        return;
      }
      flight.unsubscribe = admitted.unsubscribe ?? admitted.subscribe?.(onRow);
      await settleTurn({ flight, event, delivery, listener, sessionId: target.sessionId, sendId, admitted });
      progressed = true;
    } catch (error) {
      if (!loop.isStopped()) {
        progressed = await recordPreWorkFailure({
          event,
          delivery,
          listener,
          sessionId: flight.sessionId,
          sendId,
          error: reasonOf(error),
        });
      }
    } finally {
      flight.unsubscribe?.();
      inFlight.delete(flight.key);
      if (!deferred && progressed) scheduleDrain();
    }
  }

  async function drain(now = nowOf()): Promise<void> {
    clearImmediate(drainImmediate);
    drainImmediate = undefined;
    if (!events || loop.isStopped()) return;

    const pending = events.allPending();
    let earliestFutureRetry: number | undefined;
    const blockedDutyAgents = new Set(waitingDutyAgents);
    const inFlightDutyAgents = new Set<string>();
    for (const flight of inFlight.values()) {
      if (flight.onDuty) inFlightDutyAgents.add(flight.agentId);
    }
    const saturatedAgents = new Set<string>();
    const activeCounts = new Map<string, number>();

    for (const { event, delivery } of pending) {
      if (delivery.notifiedFailed) continue;
      const found = store.find(delivery.listenerId);
      if (!found || !found.entry.on || found.listener.paused) continue;
      if (found.agentId !== delivery.agentId || found.listener.topic !== event.topic) continue;
      const agent = hooks.agent(delivery.agentId);
      if (!agent) continue;

      const onDuty = agent.onDuty === true;
      if (delivery.nextRetryAt !== undefined && delivery.nextRetryAt > now) {
        if (earliestFutureRetry === undefined || delivery.nextRetryAt < earliestFutureRetry) {
          earliestFutureRetry = delivery.nextRetryAt;
        }
        if (onDuty) blockedDutyAgents.add(delivery.agentId);
        continue;
      }

      const key = listenerFlightKey(event.eventId, delivery.listenerId);
      if (inFlight.has(key)) continue;

      if (delivery.sessionId && hooks.echoed(delivery.sessionId, deliverySendId(event.eventId, delivery))) {
        const currentId = hooks.sessionState(delivery.sessionId).id;
        events.markConsumed(event.eventId, delivery.listenerId, { sessionId: currentId, at: now });
        hooks.onChange?.();
        continue;
      }

      if (delivery.sessionId && waiters.has(delivery.sessionId)) {
        if (onDuty) blockedDutyAgents.add(delivery.agentId);
        continue;
      }

      if (onDuty) {
        if (blockedDutyAgents.has(delivery.agentId) || inFlightDutyAgents.has(delivery.agentId)) continue;
        inFlightDutyAgents.add(delivery.agentId);
      } else {
        if (saturatedAgents.has(delivery.agentId)) continue;
        let count = activeCounts.get(delivery.agentId);
        if (count === undefined) {
          count = activeSessionsFor(delivery.agentId).length;
          activeCounts.set(delivery.agentId, count);
        }
        if (count >= maxConcurrent) {
          saturatedAgents.add(delivery.agentId);
          for (const sid of hooks.busyEventSessions(delivery.agentId)) watchSession(sid);
          continue;
        }
        activeCounts.set(delivery.agentId, count + 1);
      }

      const flight: ListenerFlight = {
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

    resetRetryTimer(now, earliestFutureRetry);
  }

  function save(id: unknown, on: unknown, listeners: unknown): void {
    const enabled = store.save(id, on, listeners);
    if (enabled) scheduleDrain();
  }

  function findDeliveryRecord(eventId: string, listenerId: string): EventPendingDelivery | undefined {
    const event = events?.get?.(eventId);
    if (event) {
      const delivery = event.deliveries.find(row => row.listenerId === listenerId);
      return delivery ? { event, delivery } : undefined;
    }
    return events?.allPending().find(row => row.event.eventId === eventId && row.delivery.listenerId === listenerId);
  }

  function retry(eventId: string, listenerId: string): RetryDeliveryOutcome {
    if (!events) return 'not-found';
    const record = findDeliveryRecord(eventId, listenerId);
    if (!record) return 'not-found';
    const { event, delivery } = record;
    const key = listenerFlightKey(eventId, listenerId);
    if (inFlight.has(key) || delivery.status !== 'pending' || !delivery.notifiedFailed) return 'busy';
    const found = store.find(listenerId);
    if (!found || found.agentId !== delivery.agentId || found.listener.topic !== event.topic) return 'not-found';
    if (!events.retryDelivery(eventId, listenerId, nowOf())) return 'busy';
    hooks.onChange?.();
    scheduleDrain();
    return 'ok';
  }

  function consumedBy(sessionId: string, doing?: string): boolean {
    if (!events || !doing) return false;
    const letter = readLetter(doing);
    if (letter?.source !== 'event') return false;
    const parsed = parseEventSendId(letter.id);
    if (!parsed) return false;
    if (!events.markConsumed(parsed.eventId, parsed.listenerId, { sessionId, at: nowOf() })) return false;
    const flight = inFlight.get(listenerFlightKey(parsed.eventId, parsed.listenerId));
    if (flight) flight.consumed = true;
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
    retryTimerAt = undefined;
    unsubLive?.();
    unsubLive = undefined;
    for (const entry of waiters.values()) entry.off();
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
    consumedBy,
    retry,
    start: loop.start,
    stop,
  };
}
