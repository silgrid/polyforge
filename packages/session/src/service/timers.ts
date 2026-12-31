import { failure as refused } from '@polyforge/kernel';
import { createAgentTimers } from '../agent-timers.ts';
import type { createAgents } from '../agents.ts';
import type { Session, SessionStore } from '../store.ts';
import type { createCommand } from './command.ts';
import type { handover } from './handover.ts';
import type { Principal, SessionOptions, Turns } from './turns.ts';

type TimersDeps = Pick<Turns, 'admit' | 'hostFor' | 'hostOf' | 'onAvailable' | 'sessionBusy'> & {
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
    timer?: string,
  ): Promise<{ sessionId: string; onDuty?: boolean }>;
  command: ReturnType<typeof createCommand>;
  removedText: string;
};

export function createTimers({
  options, store, agents, admit, hostFor, hostOf, onAvailable, sessionBusy,
  handOver, projectFor, ensure, command, removedText,
}: TimersDeps) {
  const registry = options.workspaces;
  return createAgentTimers(options.state, {
    agent: id => agents.read().find(row => row.id === id),
    async open({ agent, workspace, project, timer }) {
      if (registry && (!registry.of(workspace) || registry.deletedAt(workspace))) throw refused(409, '工作空间已注销');
      const onDuty = agents.read().find(row => row.id === agent)?.onDuty === true;
      const bound = !onDuty && project !== undefined ? await projectFor({ cwd: workspace }, project) : undefined;
      const opened = await ensure({ kind: 'user' }, { agent, cwd: workspace, ...(bound && { project: bound }) }, timer);
      return { sessionId: opened.sessionId, onDuty: 'onDuty' in opened && opened.onDuty === true };
    },
    async sendPrompt(sessionId, text, sendId) {
      await command({ kind: 'user' }, {
        session: store.sessions.get(sessionId)!,
        input: { type: 'prompt', message: text },
        images: [],
        sendId,
        verify() {},
        admitWrite() {},
      });
    },
    admitDuty(sessionId, text, sendId, wake) {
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
    },
    onAvailable: (sessionId, listener) => onAvailable(sessionId, 'user', listener),
    echoed: (sessionId, sendId) => store.turns(sessionId).some(turn => turn.requestId === sendId),
    sessionState(sessionId) {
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
    },
    onChange: () => options.onChange?.(),
  });
}
