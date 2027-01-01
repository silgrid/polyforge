import type { TurnWord } from '@polyforge/contract';
import { createAgentListeners } from '../agent-listeners.ts';
import type { Harness, Session, SessionStore } from '../store.ts';
import { createAgentDeliveryHooks, type AgentDeliveryDeps } from './agent-delivery.ts';
import type { createCommand } from './command.ts';
import { createTimers } from './timers.ts';

export function cloneSessionForModel(
  store: SessionStore,
  old: Session,
  choice: { harness: Harness; requested?: Session['requested'] },
): Session {
  const { cwd, access, agent, public: shared, startedBy, title, pinnedAt, turnWord } = old;
  const next = store.create(choice.harness, cwd, {
    requested: choice.requested,
    access,
    agent,
    public: shared ?? false,
    startedBy,
    ...sessionTriggers(old),
  });
  store.update(next, { title, pinnedAt, turnWord });
  return next;
}

export type TurnsHandovers = {
  quiet(id: string, well?: boolean): void;
  idle(id: string): void;
  ended(session: Session, well: boolean, fault?: { error: string; resetsAt?: number }): void;
  changing(id: string): boolean;
  onDuty(id: string): boolean;
  listenerWordOf(sendId?: string): TurnWord | undefined;
};

export function idleExitEligible(
  { startedBy, timer, event, kind, dispatch, archived }: Pick<Session, 'startedBy' | 'timer' | 'event' | 'kind' | 'dispatch' | 'archived'>,
  onDuty: boolean,
): boolean {
  if (kind === 'butler') return archived === true;
  if (kind || dispatch || archived) return false;
  return Boolean(startedBy) || (Boolean(timer || event) && !onDuty);
}

export function createListeners(deps: AgentDeliveryDeps) {
  const delivery = createAgentDeliveryHooks(deps);
  const cfg = deps.options.listeners;
  return createAgentListeners(deps.options.state, {
    agent: delivery.agent,
    open: input => delivery.open(input),
    admitEvent: delivery.admitEvent,
    onAvailable: (sessionId, listener) => delivery.onAvailable(sessionId, 'agent', listener),
    echoed: delivery.echoed,
    sessionState: delivery.sessionState,
    busyEventSessions: delivery.busyEventSessions,
    deleteSession: delivery.deleteSession,
    notifyFailed: cfg?.onDeliveryFailed,
    onChange: delivery.onChange,
  }, {
    events: cfg?.events,
    ...cfg?.options,
  });
}

export function sessionTriggers(session?: Pick<Session, 'timer' | 'event'>): Pick<Session, 'timer' | 'event'> {
  return {
    ...(session?.timer && { timer: session.timer }),
    ...(session?.event && { event: session.event }),
  };
}

export function createAgentTriggers(deps: AgentDeliveryDeps & { command: ReturnType<typeof createCommand> }) {
  const agentTimers = createTimers(deps);
  const agentListeners = createListeners(deps);
  return {
    view: () => ({ timers: agentTimers.view(), listeners: agentListeners.view() }),
    remove(id: string) {
      agentTimers.remove(id);
      agentListeners.remove(id);
    },
    handle(input: Record<string, unknown>): boolean {
      if (input.action === 'timers') {
        agentTimers.save(input.id, input.on, input.timers);
        return true;
      }
      if (input.action === 'listeners') {
        agentListeners.save(input.id, input.on, input.listeners);
        return true;
      }
      return false;
    },
    api: {
      startTimers: agentTimers.start,
      stopTimers: agentTimers.stop,
      checkTimers: agentTimers.tick,
      startListeners: agentListeners.start,
      stopListeners: agentListeners.stop,
      drainListeners: agentListeners.drain,
      consumedBy: agentListeners.consumedBy,
      retryEventDelivery: agentListeners.retry,
      listenerWordOf: agentListeners.wordOf,
    },
  };
}
