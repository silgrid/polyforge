import { OwnerLocalAddress } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { DirectoryContribution, Project, createMailbox } from '@polyforge/messaging';
import type { SessionNow } from '@polyforge/messaging/host';
import { isInternalSession, isTryout, liaisonAgent, type ListenerFailureNotice, type Session, type Sessions } from '@polyforge/session/host';

export const owner = { kind: 'user' } as const;
const goOnText = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';

export function recordDeliveryFailureNotice(
  mailbox: ReturnType<typeof createMailbox>,
  log: (line: string) => void,
  { event, listener, agentId, agentName, error, round }: ListenerFailureNotice,
): void {
  const box = OwnerLocalAddress;
  const reason = `topic ${event.topic}（${event.title}）：${error}`;
  void mailbox.ingest({
    id: `event-delivery:${event.eventId}:${listener.id}:${round}`,
    from: box,
    to: box,
    toName: agentName ?? agentId,
    text: reason,
    reason,
    at: new Date().toISOString(),
    read: false,
    status: 'delivered',
    source: 'system',
    notice: true,
  }).catch(err => log(errorText(err)));
}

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

export function gateTryoutCleanup(mailbox: ReturnType<typeof createMailbox>, service: Sessions) {
  let pending: Promise<void> | null | undefined;
  const cleanup = () => {
    if (pending === undefined) {
      const hasOrphan = [...service.store.sessions.values()].some(session => isTryout(session) && !service.hosts.has(session.id));
      pending = hasOrphan ? service.cleanupTryouts().finally(() => { pending = null; }) : null;
    }
    return pending ?? undefined;
  };
  const recover = mailbox.recover;
  mailbox.recover = () => cleanup()?.then(() => recover()) ?? recover();
  return { mailbox, cleanup };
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

/** Called before the engine stops. A held letter is stored and not delivered; the next start delivers it. */
export function leaveGoOn({ service, mailbox, runForWi }: {
  service: Pick<Sessions, 'hosts' | 'store'>;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'pending' | 'hold' | 'accept'>;
  runForWi(scope: Project, wi: string): { run: { status: string } } | undefined;
}) {
  for (const [id, host] of service.hosts) {
    const session = service.store.sessions.get(id)!;
    const { dispatch, butler } = session;
    const undelivered = mailbox.pending([`session:${id}`]).some(({ message }) => message.id.startsWith('go-on:'));
    if ((!host.cutShort && !undelivered) || dispatch || isTryout(session) || (butler && runForWi({ hub: butler.cell, project: butler.project }, butler.wi)?.run.status === 'active')) continue;
    void mailbox.hold(id);
    mailbox.accept({ id: `go-on:${crypto.randomUUID()}`, from: 'user:owner@localhost', to: `session:${id}`, text: goOnText,
      at: new Date().toISOString(), source: 'system' });
  }
}
