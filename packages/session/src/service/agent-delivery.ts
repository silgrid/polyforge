import { failure as refused } from '@polyforge/kernel';
import type { AgentSessionState, DutyAdmission } from '../agent-delivery.ts';
import type { ListenerTurnHandle } from '../agent-listeners.ts';
import type { createAgents } from '../agents.ts';
import type { Session, SessionStore } from '../store.ts';
import type { handover } from './handover.ts';
import type { Principal, SessionOptions, Turns } from './turns.ts';

export type AgentDeliveryDeps = Pick<Turns, 'admit' | 'hostFor' | 'hostOf' | 'onAvailable' | 'sessionBusy'> & {
  options: SessionOptions;
  store: SessionStore;
  agents: ReturnType<typeof createAgents>;
  handOver: ReturnType<typeof handover>;
  projectFor(
    session: Pick<Session, 'agent' | 'cwd' | 'dispatch' | 'butler'> & { id?: string },
    wanted: unknown,
  ): Promise<string | undefined>;
  ensure(
    principal: Principal,
    input: Record<string, unknown>,
    opener?: { timer?: string; event?: string },
  ): Promise<{ sessionId: string; onDuty?: boolean; existing?: boolean }>;
  erase(principal: Principal, input: { id: string; removeWorktrees: boolean }): Promise<unknown>;
  removedText: string;
};

export function createAgentDeliveryHooks({
  options, store, agents, admit, hostFor, hostOf, onAvailable, sessionBusy,
  handOver, projectFor, ensure, erase, removedText,
}: AgentDeliveryDeps) {
  const registry = options.workspaces;

  function agent(id: string) {
    return agents.read().find(row => row.id === id);
  }

  async function open(input: {
    agent: string;
    workspace: string;
    project?: string;
    timer?: string;
    event?: string;
  }): Promise<{ sessionId: string; onDuty: boolean; created: boolean }> {
    if (registry && (!registry.of(input.workspace) || registry.deletedAt(input.workspace))) {
      throw refused(409, '工作空间已注销');
    }
    const onDuty = agent(input.agent)?.onDuty === true;
    const bound = !onDuty && input.project !== undefined
      ? await projectFor({ cwd: input.workspace }, input.project)
      : undefined;
    const opener = input.timer ? { timer: input.timer } : input.event ? { event: input.event } : undefined;
    const opened = await ensure(
      { kind: 'user' },
      { agent: input.agent, cwd: input.workspace, ...(bound && { project: bound }) },
      opener,
    );
    const duty = 'onDuty' in opened && opened.onDuty === true;
    const existing = 'existing' in opened && opened.existing === true;
    return { sessionId: opened.sessionId, onDuty: duty, created: !duty && !existing };
  }

  function admitDuty(sessionId: string, text: string, sendId: string, wake: boolean): DutyAdmission {
    const session = store.sessions.get(sessionId);
    if (!session) return { outcome: 'refused', detail: '值守会话已删除。' };
    if (registry?.deletedAt(session.cwd)) return { outcome: 'refused', detail: removedText };
    const host = wake ? hostFor(session) : hostOf(sessionId);
    if (!host || (!wake && host.gone)) return { outcome: 'refused', detail: '值守会话已停止。' };
    const result = admit({ id: sessionId, text, sendId, source: 'user' });
    if (result instanceof Promise || result.outcome === 'deferred') return { outcome: 'deferred' };
    if (result.outcome === 'refused') return { outcome: 'refused', detail: result.detail ?? result.reason };
    options.onPrompt?.(sessionId);
    return { outcome: 'accepted', submitted: result.turn.submitted };
  }

  function admitEvent(
    sessionId: string,
    text: string,
    sendId: string,
    onEvent?: (event: Record<string, unknown>) => void,
  ): ListenerTurnHandle {
    const session = store.sessions.get(sessionId);
    if (!session) return { outcome: 'refused', detail: '会话已删除。' };
    if (registry?.deletedAt(session.cwd)) return { outcome: 'refused', detail: removedText };
    const host = hostFor(session);
    const unsub = onEvent ? host.subscribe(event => onEvent(event), false) : undefined;
    const result = admit({ id: sessionId, text, sendId, source: 'agent' });
    if (result instanceof Promise || result.outcome === 'deferred') {
      unsub?.();
      return { outcome: 'deferred' };
    }
    if (result.outcome === 'refused') {
      unsub?.();
      return { outcome: 'refused', detail: result.detail ?? result.reason };
    }
    return {
      outcome: 'accepted',
      submitted: result.turn.submitted,
      done: result.turn.done,
      unsubscribe: unsub ?? (() => {}),
    };
  }

  function echoed(sessionId: string, sendId: string): boolean {
    const visited = new Set<string>();
    let current: string | undefined = sessionId;
    while (current && !visited.has(current)) {
      visited.add(current);
      if (store.turns(current).some(turn => turn.requestId === sendId)) return true;
      current = store.sessions.get(current)?.handedTo;
    }
    return false;
  }

  function sessionState(sessionId: string): AgentSessionState {
    const id = store.heir(sessionId);
    const session = store.sessions.get(id);
    if (!session) return { id, exists: false };
    const host = hostOf(id);
    const status = host?.status();
    return {
      id,
      exists: true,
      archived: session.archived === true,
      awaiting: status?.awaitingInput === true,
      busy: sessionBusy(id) || Boolean(handOver.childAtWork(session)),
      unfinished: session.doing !== undefined,
      runningOpener: status?.running ? host?.opener : undefined,
    };
  }

  function busyEventSessions(agentId: string): string[] {
    const ids: string[] = [];
    for (const session of store.sessions.values()) {
      if (session.event && session.agent?.id === agentId && !session.archived && sessionBusy(session.id)) {
        ids.push(session.id);
      }
    }
    return ids;
  }

  async function deleteSession(sessionId: string, sendId?: string): Promise<void> {
    const session = store.sessions.get(sessionId);
    if (!session || !session.event || session.archived || session.handedTo || sessionBusy(sessionId)) return;
    if (store.turns(sessionId).some(turn => !sendId || turn.requestId !== sendId)) return;
    await erase({ kind: 'user' }, { id: sessionId, removeWorktrees: false });
  }

  return {
    agent,
    open,
    admitDuty,
    admitEvent,
    onAvailable,
    echoed,
    sessionState,
    busyEventSessions,
    deleteSession,
    onChange: () => options.onChange?.(),
  };
}
