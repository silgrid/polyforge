import type { DirectoryContribution } from '@polyforge/messaging';
import type { SessionNow } from '@polyforge/messaging/host';
import { isInternalSession, liaisonAgent, type Session, type Sessions } from '@polyforge/session/host';

export const owner = { kind: 'user' } as const;

export function autoName({ firstMessage, agent }: Session, limit: number): string {
  const words = (firstMessage ?? agent?.name ?? '').replace(/\s+/gu, ' ').trim();
  return Array.from(words).slice(0, limit).join('');
}

export function calledBy(session: Session): { name?: string; auto?: string } {
  const { title, agent } = session;
  if (agent?.id === liaisonAgent) return { name: agent.name };
  const auto = autoName(session, 40);
  return { ...(title && { name: title }), ...(auto && { auto }) };
}

export function eachPlaceOnce<T>(read: (cwd: string) => T): (cwd: string) => T {
  const known = new Map<string, T>();
  return cwd => {
    if (!known.has(cwd)) known.set(cwd, read(cwd));
    return known.get(cwd)!;
  };
}

export function readSessionNow(
  service: Pick<Sessions, 'store' | 'hosts' | 'running'>,
  stepOf: (id: string) => unknown,
  id: string,
): SessionNow | undefined {
  const { store, hosts } = service, known = store.sessions.get(id), starter = store.sessions.get(known?.startedBy ?? '');
  const host = hosts.get(id), status = host?.status();
  return known && {
    away: starter?.archived === true || known.handedTo !== undefined || (starter?.dispatch === 'step' && !stepOf(starter.id)),
    running: service.running(id),
    awaiting: status?.awaitingInput === true,
    background: (host?.backgroundTasks() ?? []).flatMap(({ kind, taskId }) => kind === 'cron' ? [] : [taskId]),
    closed: host?.closed === true, gone: host?.gone !== false, stopped: host?.stopped === true,
    opener: host?.opener, answers: since => store.answersSince(id, since),
  };
}

export function directorySnapshot({ service, workspaces, workspaceState, cells }: {
  service: Pick<Sessions, 'store' | 'hosts'>;
  workspaces?: { of(cwd: string): string | undefined };
  workspaceState(cwd: string): 'active' | 'disabled' | 'deleted';
  cells(): ReadonlyMap<string, { directory(): DirectoryContribution }>;
}) {
  const placeOf = eachPlaceOnce(cwd => ({ workspace: workspaces?.of(cwd), state: workspaceState(cwd) }));
  const sessionRows = [...service.store.sessions.values()].filter(session => !service.store.blank(session) && !isInternalSession(session)).map(session => {
    const { workspace, state } = placeOf(session.cwd);
    const model = session.requested?.model;
    return {
      id: session.id, harness: session.harness, cwd: session.cwd,
      ...(session.title ? { title: session.title } : { autoName: autoName(session, 160) }),
      ...(session.archived && { archived: true }),
      inFlight: service.hosts.get(session.id)?.status().running === true,
      ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
      lastActiveAt: new Date(service.store.lastMessageAt(session)).toISOString(),
      ...(workspace && { workspace }),
      workspaceState: state,
      ...(session.butler && { butler: session.butler }),
      ...(session.dispatch && { dispatch: session.dispatch }),
      ...(session.startedBy && { startedBy: session.startedBy }),
      ...(session.kind && { kind: session.kind }),
    };
  });
  const contributions = [...cells().values()].map(connection => connection.directory());
  return {
    sessions: sessionRows,
    mappings: contributions.flatMap(contribution => contribution.mappings ?? []),
    executions: contributions.flatMap(contribution => contribution.executions ?? []),
    butlers: contributions.flatMap(contribution => contribution.butlers ?? []),
  };
}
