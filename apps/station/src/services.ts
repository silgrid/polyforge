import type { projectDrivers } from '@polyforge/execution';
import type { AihubClient } from '@polyforge/hub';
import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, ownerAnswers, recordOwnerAnswer, returnedToDraft, ticketOpen, type Guard, type LedgerEntry, type Run, type runTools } from '@polyforge/execution';
import { butlerAddress, createDirectory, createMailbox, deliveryText, formalOwner, sameDispatch, sessionIDOf, type DirectoryContribution, type LocalAddress, type MailDispatch, type MemberMailboxPort, type Message, type Project } from '@polyforge/messaging';
import { createDrafts, createPostOffice } from '@polyforge/messaging/station';
import { sessions, useRefusal, type Harness, type Session, type SessionOptions, type TurnLimits } from '@polyforge/session/service';
import { readLetter, type HarnessUse } from '@polyforge/contract';
import { defaultMaxConcurrentJobs } from '@polyforge/settings';
import { errorText, PfError } from '@polyforge/kernel';
import { bindEventSources } from './events.ts';

export const owner = { kind: 'user' } as const;
export type FormalCell = {
  root: string;
  guard?: { list(): Array<{ wi: string; lane?: unknown }>; ledger?(wi: string): LedgerEntry[] };
  /** Makes the ticket's capsule when this host has none. */
  placeCapsule?(wi: string): Promise<void>;
  ownerAnswerRecorded?(wi: string): void;
};
export interface Connected {
  root: string;
  client: AihubClient;
  hub?: string;
  machine: string;
  guard: Guard;
  turnLimits(): TurnLimits;
  projects: ReturnType<typeof projectDrivers>;
  claims: { sessionID(wi: string): string | undefined; projectOf?(wi: string): string | undefined };
  tools: ReturnType<typeof runTools>;
  activityRows(): import('@polyforge/contract/host').api.MachineLiveJob[];
  cardFacts?(): Promise<import('@polyforge/contract').LocalCardFacts>;
  quotaOf?(run: Run): import('@polyforge/contract').RunMembers['quota'];
  retryClaimed?(wi: string): unknown;
  parkOf?(run: Run): 'parked' | 'paused' | undefined;
  answerWaiting?(wi: string, text: string): Promise<{ id: string } | undefined>;
  projectOf(session: string): string | undefined;
  /** The projects a session's workspace is bound to on this connection. */
  projectsAt?(cwd: string): string[];
  directory(): DirectoryContribution;
  memberMailbox?: MemberMailboxPort;
  /** Makes the ticket's capsule when this host has none. */
  placeCapsule?(wi: string): Promise<void>;
  ownerAnswerRecorded?(wi: string): void;
  reconcile(): Promise<void>;
  stop(): Promise<void>;
}

function transientMail(error: unknown): string | undefined {
  const refusal = error instanceof PfError ? error : undefined;
  const text = `${error instanceof Error ? error.message : String(error)} ${refusal?.detail ?? ''} ${refusal?.extra?.text ?? ''}`;
  const match = /claude-steer-not-ready|claude-self-started|steer-not-ready|self-started|turn-busy|turn-starting|turn-stopping|turn-ended|session-busy|lifecycle|compacting|not running|换代/i.exec(text);
  return match?.[0];
}

function restartResume(guard: Guard, run: Run, message: Message, session: string) {
  if (!formalOwner(message) || !message.toDispatch || !run.step || (message.workItem ?? message.ref?.wi) !== run.wi) return undefined;
  const dispatch = message.toDispatch;
  if (dispatch.session !== session || dispatch.step !== run.step || dispatch.round === undefined) return undefined;
  return dispatch.round <= run.round ? guard.restartDispatch(run.wi, session, dispatch.round) : undefined;
}

export function stationServices(options: SessionOptions, bus = createBus(), log: (line: string) => void = console.error, jobs = defaultMaxConcurrentJobs()) {
  const formalCells = new Map<string, FormalCell>();
  const hubs = new Map<string, Connected>();
  const cellFor = (profile: string): FormalCell | undefined => formalCells.get(profile) ?? hubs.get(profile);
  const waking = new Set<string>();
  function viewOf(id: string) {
    for (const [profile, connection] of hubs) {
      const view = connection.guard.view?.(id);
      if (view) return { profile, connection, view };
    }
  }
  function runOf(connection: Connected, wi: string) {
    return connection.guard.list().find(run => run.wi === wi);
  }
  const memberFor = (address: LocalAddress) => firstOf(connection => connection.memberMailbox?.resolve?.(address));
  function firstOf<T>(find: (connection: Connected) => T | undefined): T | undefined {
    for (const connection of hubs.values()) {
      const found = find(connection);
      if (found) return found;
    }
  }
  /** The ticket member that wrote a letter: a step id, or `butler` for the ticket butler. */
  function senderLabel(connection: Connected, run: Run, from: string): string | undefined {
    const step = Object.entries(connection.guard.members(run.wi).agents).find(([, id]) => from === `session:${id}`)?.[0];
    const butler = service.store.sessions.get(from.slice('session:'.length))?.butler;
    const current = connection.projects.rowFor(run.lane.project, run.wi)?.view().sessionId;
    return step ?? (from === `session:${current}` || (butler?.wi === run.wi && butler.project === run.lane.project) ? 'butler' : undefined);
  }
  /** Undelivered letters from ticket members, to one member or to any member of the ticket. */
  function memberMail(connection: Connected, run: Run, step?: string) {
    const { agents } = connection.guard.members(run.wi);
    return mailbox.pending(step ? [`session:${agents[step]}` as LocalAddress] : undefined).filter(({ message }) =>
      senderLabel(connection, run, String(message.from)) !== undefined && (step !== undefined ||
        memberFor(message.to as LocalAddress)?.wi === run.wi || senderLabel(connection, run, String(message.to)) !== undefined ||
        (String(message.to).startsWith('butler:') && message.workItem === run.wi)));
  }
  const memberSessions = (connection: Connected, run: Run) => [run.session,
    ...Object.values(connection.guard.members(run.wi).woken).filter(woken => woken.live).map(woken => woken.session)]
    .filter((id): id is string => id !== undefined);
  function stayRound(id: string): boolean {
    const found = viewOf(id);
    const run = found && runOf(found.connection, found.view.wi);
    if (!found || run?.status !== 'active') return false;
    const { connection, view } = found;
    if (view.round === 0) {
      return waking.has(`${found.profile}\0${run.wi}\0${view.step}`) ||
        mailbox.pending([`session:${connection.guard.members(run.wi).agents[view.step]}` as LocalAddress]).length > 0;
    }
    const butler = connection.projects.rowFor(run.lane.project, run.wi)?.view().sessionId;
    return connection.tools.undelivered(id) || [...waking].some(key => key.startsWith(`${found.profile}\0${run.wi}\0`)) ||
      [...memberSessions(connection, run), butler].some(other => other && other !== id && (service.hosts.get(other)?.status().running || service.quotaUntil(other))) ||
      memberMail(connection, run).length > 0;
  }
  function sessionLimits(id: string): TurnLimits {
    const found = viewOf(id);
    if (!found) return typeof options.limits === 'function' ? options.limits(id) : options.limits ?? {};
    const { connection, view } = found;
    return { ...connection.turnLimits(), ...(view.round === 0 && { stepTimeoutMs: connection.guard.budgetOf(view.wi, view.step) }) };
  }
  const slots = new Slots({ job: jobs, task: jobs, heavy: 1 }, bus);
  function hub(profile: string) {
    const connected = hubs.get(profile);
    if (!connected) throw new PfError('DAEMON-404', `No serving connection for ${profile}`);
    return connected;
  }
  function projectOf(id: string): Project | undefined {
    for (const [hub, connection] of hubs) {
      const project = connection.projectOf(id);
      if (project) return { hub, project };
    }
  }
  const workspaceState = (cwd: string): 'active' | 'disabled' | 'deleted' => {
    if (options.workspaces?.deletedAt(cwd)) return 'deleted';
    if (options.workspaces?.disabledAt(cwd)) return 'disabled';
    return 'active';
  };
  /** What a session goes by to others: the owner's name for it, else the head of its first message. */
  function calledBy({ title, firstMessage }: Session): { name?: string; auto?: string } {
    const words = (readLetter(firstMessage ?? '')?.text ?? firstMessage ?? '').replace(/\s+/gu, ' ').trim();
    return { ...(title && { name: title }), ...(words && { auto: Array.from(words).slice(0, 40).join('') }) };
  }
  /** A session, and whether it takes no more letters. */
  function sessionNamed(id: string): { name?: string; gone?: true } | undefined {
    const session = service.store.sessions.get(id);
    if (!session) return undefined;
    const { name, auto } = calledBy(session), called = name ?? auto;
    return { ...(called && { name: called }), ...((session.archived || session.kind === 'workflow') && { gone: true }) };
  }
  const service = sessions({ ...options, limits: sessionLimits,
    onChange() { options.onChange?.(); office.sessionsChanged(); }, stayRound: options.stayRound ?? stayRound,
    takeNextForDispatch: options.takeNextForDispatch ?? takeNextForDispatch,
    publish(topic, kind, data) {
      bus.publish(topic, kind, data);
      const id = topic.slice('session/'.length);
      if (kind === 'session.row') {
        mailbox.sessionRow(id, data);
        // The service judges the turn after it told of its end: one that waits for its allowance is not over.
        if (data.type === 'agent_settled' || data.type === 'prompt_done') queueMicrotask(() => recheckForSession(id));
        return;
      }
      const { butler } = service.store.sessions.get(id) ?? {};
      if (butler) {
        bus.publish(topics.run(butler.cell, butler.wi), kind, { ...data, wi: butler.wi });
        return;
      }
      const located = viewOf(id);
      for (const [profile, connection] of hubs) {
        if (located && located.profile !== profile) continue;
        const { guard, tools } = connection;
        const run = located ? guard.list().find(row => row.wi === located.view.wi)
          : guard.list().find(row => row.session === id);
        if (!run) continue;
        if (kind === 'step.ended') {
          void Promise.resolve(tools?.ended?.(id, String(data.cause ?? 'exit'))).catch(error => log(errorText(error)))
            .finally(() => recheckTicket(profile, connection, run.wi));
        } else if (located?.view.round === 0 && kind === 'step.overtime') {
          // A woken member's timeout is reported as member.failed only; the ticket topic must not see step.overtime.
          void Promise.resolve(tools?.ended?.(id, String(data.cause ?? kind))).catch(error => log(errorText(error)))
            .finally(() => recheckTicket(profile, connection, run.wi));
        } else {
          bus.publish(topics.run(profile, run.wi), kind, { ...data, wi: run.wi, ...(located && { step: located.view.step }) });
          if (located?.view.round === 0 && kind === 'step.stalled') {
            void Promise.resolve(tools?.ended?.(id, String(data.cause ?? kind))).catch(error => log(errorText(error)))
              .finally(() => recheckTicket(profile, connection, run.wi));
          }
        }
        break;
      }
    } });
  function protocolOf(session: { harness: Harness }): string {
    return (options.stepAdapters?.[session.harness] ?? options.adapters[session.harness])?.protocol ?? session.harness;
  }
  function runForWi(scope: Project, wi: string | undefined) {
    if (!wi) return;
    const connection = hubs.get(scope.hub);
    const run = connection?.guard.list().find(row => row.wi === wi && row.lane.project === scope.project);
    return run ? { connection: connection!, run } : undefined;
  }
  function recheckForSession(id: string) {
    const session = service.store.sessions.get(id);
    if (!session?.butler || session.butler.wi === undefined) return;
    const connection = hubs.get(session.butler.cell);
    if (connection) recheckTicket(session.butler.cell, connection, session.butler.wi);
  }
  function startWake(connection: Connected, profile: string, wi: string, step: string, from: string) {
    const key = `${profile}\0${wi}\0${step}`;
    if (waking.has(key)) return;
    waking.add(key);
    void (async () => {
      try {
        const { state, session } = await connection.tools.wake({ wi, step, from });
        if (state === 'awake' && !service.hosts.has(session!)) await connection.tools.ended(session!, 'exit_other');
        waking.delete(key);
        // A wake that opened no reply and has no letter left would never close by itself.
        if (session && connection.guard.view(session)?.round === 0 && !service.hosts.get(session)?.status().running && !stayRound(session)) {
          await connection.tools.ended(session, 'ended_without_result');
        }
      } catch (error) {
        log(`wake ${wi}/${step}: ${errorText(error)}`);
        const run = runOf(connection, wi);
        const fixed = connection.guard.members(wi).agents[step];
        if (run) await mailbox.failPending(`session:${fixed}` as LocalAddress, errorText(error),
          message => senderLabel(connection, run, String(message.from)) !== undefined);
      }
    })().catch(error => log(errorText(error))).finally(() => {
      waking.delete(key);
      recheckTicket(profile, connection, wi);
    });
  }
  /** Wakes sleeping members with undelivered letters and asks waiting sessions again whether anyone can wake them. */
  function recheckTicket(profile: string, connection: Connected, wi: string) {
    const run = runOf(connection, wi);
    if (!run || run.status !== 'active' || run.tool) return;
    const { agents, woken } = connection.guard.members(wi);
    for (const step of Object.keys(agents)) {
      const session = run.step === step && run.session ? run.session : woken[step]?.live ? woken[step].session : undefined;
      if (session && service.hosts.has(session)) continue;
      const letter = memberMail(connection, run, step)[0];
      if (letter && !(run.step === step && run.session)) {
        startWake(connection, profile, wi, step, senderLabel(connection, run, String(letter.message.from))!);
      }
    }
    for (const id of memberSessions(connection, run)) service.reconsider(id);
  }
  function butlerSessionFor(scope: Project, wi: string) {
    return [...service.store.sessions.values()]
      .filter(row => row.kind === 'butler' && !row.archived && row.butler?.cell === scope.hub &&
        row.butler?.project === scope.project && row.butler?.wi === wi)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
  }
  function ticketIsOpen(scope: Project, wi: string) {
    const run = hubs.get(scope.hub)?.guard.list().find(row => row.wi === wi && row.lane.project === scope.project);
    return run !== undefined && ticketOpen(run);
  }
  function dispatchKey(profile: string, wi: string, step: string, round: number, session: string) {
    return `${profile}/${wi}/${step}/${round}/${session}`;
  }
  const stepMailText = (message: Message, round: number) => formalOwner(message) ? message.text
    : `${round === 0 ? '还没轮到你\n' : ''}${deliveryText(message)}`;
  async function takeNextForDispatch(input: { id: string; token: string; dispatch?: string }) {
    const located = viewOf(input.id);
    const run = located ? runOf(located.connection, located.view.wi) : undefined;
    const woken = located?.view.round === 0;
    if (!located || !run || run.status !== 'active' || (woken ? !!run.tool : run.awaiting !== 'session' || run.session !== input.id)) {
      const stale = located && run ? { step: located.view.step, round: located.view.round, session: input.id } : undefined;
      await mailbox.expireDispatch(input.id, 'dispatch-ended', stale);
      return undefined;
    }
    const current: MailDispatch = { step: located.view.step, round: located.view.round, session: input.id };
    const key = dispatchKey(located.profile, run.wi, current.step!, current.round!, current.session!);
    if (input.dispatch !== undefined && input.dispatch !== key) return undefined;
    const brief = woken ? undefined : located.connection.tools?.takeBrief(input.id, key);
    if (brief) return brief;
    const picked = await mailbox.takeForDispatch(input.id, current);
    if (!picked) return undefined;
    const after = viewOf(input.id);
    const afterRun = after ? runOf(after.connection, after.view.wi) : undefined;
    if (!after || !afterRun || afterRun.status !== 'active' || after.view.round !== current.round || after.view.step !== current.step ||
        (woken && (!!afterRun.tool || after.view.session !== input.id))) {
      await mailbox.expireDispatch(input.id, 'dispatch-ended', current);
      return undefined;
    }
    return { text: stepMailText(picked, current.round!), sendId: picked.id, dispatch: key };
  }
  function formalRoot(scope: Project) {
    return cellFor(scope.hub)?.root;
  }
  function formalState(scope: Project, message: Message) {
    const wi = message.workItem ?? message.ref?.wi;
    const root = formalRoot(scope);
    if (!wi || !root) return undefined;
    return ownerAnswers(root, wi).find(answer => answer.id === message.id)?.state;
  }
  /** The last answer being kept for each ticket: a capsule still to be made must not let a later answer pass an earlier one. */
  const keeping = new Map<string, Promise<unknown>>();
  async function persistFormal(input: { scope: Project; message: Message; run?: { wi: string; lane?: unknown }; reason?: string }) {
    const { scope, message, run, reason } = input;
    const cell = cellFor(scope.hub);
    const root = cell?.root;
    if (!root) return false;
    const wi = run?.wi ?? message.workItem ?? message.ref?.wi;
    if (!wi || !/^[A-Za-z0-9_.-]+$/.test(wi)) {
      throw new PfError('CORE-500', 'Cannot persist the owner answer without a work item.');
    }
    const keep = async () => {
      const found = run ?? cell?.guard?.list().find(row => row.wi === wi);
      const opened = !found && cell?.guard?.ledger?.(wi)[0]?.change;
      await cell.placeCapsule?.(wi);
      const written = recordOwnerAnswer(root, wi, { id: message.id, wi, project: message.project ?? scope.project,
        text: message.text, ...(message.by && { by: message.by }), at: message.at,
        ...(message.step && { step: message.step }),
        ...(message.dispatch?.round !== undefined && { round: message.dispatch.round }),
        ...(message.dispatch?.session && { session: message.dispatch.session }),
        ...(message.dispatch && { dispatch: message.dispatch }),
        ...(reason && { reason }), frozenLane: found?.lane ?? (opened && opened.kind === 'run.opened' ? opened.lane : null) });
      if (written) cell?.ownerAnswerRecorded?.(wi);
      return true;
    };
    const key = `${scope.hub}/${wi}`;
    const next = (keeping.get(key) ?? Promise.resolve()).then(keep, keep);
    keeping.set(key, next);
    try { return await next; }
    finally { if (keeping.get(key) === next) keeping.delete(key); }
  }
  const mailbox = createMailbox({ state: options.state, bus, projectOf,
    members: { fixedStep: session => firstOf(connection => connection.memberMailbox?.fixedStep?.(session)), resolve: memberFor },
    agent: sessionNamed,
    available: input => service.onAvailable(input.id, input.source, input.retry, false, input.steer === true),
    ticketOpen: ticketIsOpen,
    ticketClaimed: (scope, wi) => hubs.get(scope.hub)?.claims.sessionID(wi) !== undefined,
    ticketSlug(scope, wi) {
      const slug = runForWi(scope, wi)?.run.lane.slug;
      return typeof slug === 'string' ? slug : undefined;
    },
    butlerTicket: id => service.store.sessions.get(id)?.butler?.wi,
    resolveButler(scope, wi) {
      const session = hubs.get(scope.hub)?.projects.rowFor(scope.project, wi)?.view().sessionId;
      return session ? `session:${session}` : undefined;
    },
    dispatchOf(id) {
      const located = viewOf(id);
      if (located) {
        const run = runOf(located.connection, located.view.wi);
        if (run?.status === 'active') return { step: located.view.step, round: located.view.round, session: id };
      }
      const session = service.store.sessions.get(id);
      if (session?.butler) {
        const current = butlerSessionFor({ hub: session.butler.cell, project: session.butler.project }, session.butler.wi);
        const row = hubs.get(session.butler.cell)?.projects.rowFor(session.butler.project, session.butler.wi);
        if (current?.id === id && row?.view().sessionId === id) return { session: id, generation: session.butler.generation };
      }
      return undefined;
    },
    formalRoute({ run }) {
      const session = run.session ? service.store.sessions.get(run.session) : undefined;
      return run.status === 'active' && session?.dispatch === 'step' ? 'direct' : 'execution';
    },
    async recordFormal({ scope, message, run, reason }) {
      if (!formalRoot(scope)) throw new PfError('CORE-409', 'Execution cell is not ready.');
      await persistFormal({ scope, message, ...(run ? { run } : {}), ...(reason ? { reason } : {}) });
    },
    formalState({ scope, message }) {
      return formalState(scope, message);
    },
    notifyFailure({ message }) {
      const connection = message.hub ? hubs.get(message.hub) : undefined;
      const wi = message.workItem ?? message.ref?.wi;
      if (connection && wi) recheckTicket(message.hub!, connection, wi);
    },
    formalUndelivered({ message, reason }) {
      const scope = message.hub && message.project ? { hub: message.hub, project: message.project } : undefined;
      if (!scope) throw new PfError('CORE-500', 'Cannot persist the owner answer without its project.');
      return persistFormal({ scope, message, reason });
    },
    async deliver(input) {
      const result = await service.deliver(owner, input);
      return result === 'queued' || (typeof result === 'object' && result.accepted === false && result.deferred)
        ? 'queued' as const : undefined;
    },
    formal({ scope, message }) {
      const found = runForWi(scope, message.ref?.wi);
      if (!found?.run.session || found.run.status !== 'active') return undefined;
      const session = found.run.session;
      const dispatch: MailDispatch = { step: found.run.step, round: found.run.round, session };
      const frozen = message.dispatch ?? message.toDispatch;
      if (!frozen || !sameDispatch(frozen, dispatch)) return undefined;
      return { address: `session:${session}` as const, message: {
        from: 'owner', source: 'user', hub: scope.hub, project: scope.project, scope,
        workItem: found.run.wi, step: found.run.step, dispatch, toDispatch: dispatch } };
    },
    async admitMail({ address, message, onBoundary }) {
      const formal = formalOwner(message);
      const failed = (reason: string) => ({ outcome: 'failed' as const, reason });
      const later = (reason: string) => ({ outcome: 'deferred' as const, reason, wait: false });
      const member = memberFor(address);
      if (!member && address.startsWith('session:') && !service.store.sessions.has(address.slice('session:'.length)) && !hubs.size && message.hub !== undefined) return later('connections-starting');
      let target: LocalAddress | undefined = member?.kind === 'butler' ? member.target : address;
      if (member?.kind === 'step') target = member.session;
      const entry = member && [...hubs].find(([, connection]) => runOf(connection, member.wi));
      const run = member && entry && runOf(entry[1], member.wi);
      if (run?.status === 'done' || run?.status === 'fail') return failed(formal ? 'dispatch-ended' : 'ticket-ended');
      if (member?.kind === 'step' && run && entry && !formal) {
        const [profile, connection] = entry;
        if (run.status !== 'active') return later('ticket-not-active');
        if (run.tool) return later('tool-running');
        const id = target?.slice('session:'.length);
        const step = connection.guard.view(sessionIDOf(address) ?? '')?.step ??
          Object.entries(connection.guard.members(run.wi).agents).find(([, fixed]) => address === `session:${fixed}`)![0];
        if (!id || !service.hosts.has(id)) {
          // The ledger still names a session that is closing: its end rechecks the ticket.
          if (id && run.session === id) return later('member-not-awake');
          const from = senderLabel(connection, run, String(message.from));
          if (from) startWake(connection, profile, run.wi, step, from);
          return later(from ? 'member-wake' : 'member-not-awake');
        }
      }
      if (!target?.startsWith('session:')) return later(target ? 'butler-not-ready' : 'member-not-awake');
      const id = target.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session) return failed('session-not-found');
      if (session.kind === 'workflow') return failed('session-workflow');
      if (session.archived) return failed('session-archived');
      const workspace = workspaceState(session.cwd);
      if (workspace !== 'active') return failed(`workspace-${workspace}`);
      if (session.dispatch === 'step') {
        const found = viewOf(id);
        const active = found && runOf(found.connection, found.view.wi);
        if (!found && !service.hosts.has(id) && (message.hub !== undefined ? !hubs.has(message.hub) : hubs.size === 0)) return later('connections-starting');
        if (!found || active?.status !== 'active' || (found.view.round > 0 && active.awaiting !== 'session')) {
          const scope = message.hub !== undefined && message.project !== undefined ? { hub: message.hub, project: message.project } : message.scope;
          const waiting = formal && message.toDispatch && scope ? runForWi(scope, message.workItem ?? message.ref?.wi) : undefined;
          return waiting?.run.status === 'active' && waiting.run.awaiting === 'butler' &&
            restartResume(waiting.connection.guard, waiting.run, message, id)?.ended ? later('dispatch-restart') : failed('dispatch-ended');
        }
        if (!service.hosts.has(id)) return failed('dispatch-ended');
        const { view } = found;
        const boundaryOnly = protocolOf(session) === 'acp';
        if (message.toDispatch && !sameDispatch(message.toDispatch, { step: view.step, round: view.round, session: id })) {
          const chain = restartResume(found.connection.guard, active, message, id);
          if (!chain || chain.ended) return failed('dispatch-ended');
          if (boundaryOnly && onBoundary) {
            const dispatch = dispatchKey(found.profile, active.wi, view.step, view.round, id);
            const opening = service.admit({ id, text: message.text, sendId: message.id, source: 'user', dispatch });
            const result = opening instanceof Promise ? await opening : opening;
            if (result.outcome === 'accepted') {
              // Arm the brief before a synchronous response can reach beforeSettle.
              onBoundary();
              await result.turn.submitted;
              return { outcome: 'accepted' };
            }
            if (result.outcome === 'refused') return failed(result.reason);
          }
        }
        const host = service.hosts.get(id)!;
        if (boundaryOnly && !host.openingAvailable()) return later('dispatch-boundary');
        const source = message.source === 'user' ? 'user' as const : 'agent' as const;
        const text = stepMailText(message, view.round);
        try {
          const result = !formal && host.status().running
            ? await service.admit({ id, text, sendId: message.id, source, mode: 'steer' })
            : await service.deliver(owner, { id, text, sendId: message.id, source: formal ? 'user' : source });
          if (result === 'queued') return { outcome: 'accepted', queued: true };
          if ('accepted' in result) return result.accepted ? { outcome: 'accepted' } : { outcome: 'deferred', reason: result.reason };
          if (result.outcome === 'accepted') return { outcome: 'accepted', queued: true };
          return { outcome: result.outcome === 'deferred' || transientMail(new Error(result.reason)) ? 'deferred' : 'failed', reason: result.reason };
        } catch (error) {
          const transient = transientMail(error);
          if (/not running/i.test(transient ?? '')) return formal ? failed('dispatch-ended') : later('member-not-awake');
          return transient ? { outcome: 'deferred', reason: transient,
            wait: /steer-not-ready|self-started|turn-busy|turn-starting|lifecycle|compacting/i.test(transient) }
            : failed(error instanceof PfError ? error.detail : errorText(error));
        }
      }
      if (session.butler) {
        const connection = hubs.get(session.butler.cell);
        if (!connection) return { outcome: 'deferred', reason: 'connections-starting', wait: false };
        const targetGeneration = message.toGeneration ?? message.toDispatch?.generation ?? message.generation;
        if (targetGeneration !== undefined && targetGeneration !== session.butler.generation) {
          return { outcome: 'failed', reason: 'stale-generation' };
        }
        const row = connection.projects.rowFor(session.butler.project, session.butler.wi);
        if (!row) return { outcome: 'deferred', reason: 'butler-not-ready', wait: false };
        if (row.view().sessionId !== id) return { outcome: 'failed', reason: 'stale-generation' };
        if (!service.hosts.has(id)) {
          try {
            if (await row.attach() !== id) return { outcome: 'failed', reason: 'stale-generation' };
          } catch (error) {
            // The host is stopping: the letter waits for its next start.
            if (hubs.get(session.butler.cell) !== connection) return { outcome: 'deferred', reason: 'connections-starting', wait: false };
            return { outcome: 'failed', reason: errorText(error) };
          }
        }
      } else if (!service.hosts.has(id)) {
        try { await service.resume(owner, { id }); }
        catch (error) { return { outcome: 'failed', reason: errorText(error) }; }
      }
      try {
        const source = message.source === 'user' ? 'user' : 'agent';
        const result = await service.admit({ id, text: deliveryText(message), sendId: message.id, source });
        if (result.outcome === 'accepted') {
          try { await result.turn.submitted; } catch (error) {
            if (/not running/i.test(transientMail(error) ?? '')) return { outcome: 'deferred', reason: 'not-running' };
            return { outcome: 'failed', reason: error instanceof PfError ? error.detail : errorText(error) };
          }
          return { outcome: 'accepted' };
        }
        if (result.outcome === 'deferred') {
          return { outcome: 'deferred', reason: result.reason,
            wait: result.reason === 'session-busy' || result.reason === 'lifecycle' };
        }
        return { outcome: 'failed', reason: result.reason };
      } catch (error) {
        const detail = error instanceof PfError ? error.detail : errorText(error);
        if (transientMail(error)) return { outcome: 'deferred', reason: detail };
        return { outcome: 'failed', reason: detail };
      }
    },
    async echoed({ address, message }) {
      const member = memberFor(address);
      const concrete = member?.kind === 'step' ? member.session
        : member?.kind === 'butler' ? member.target
        : address.startsWith('session:') ? address as LocalAddress : undefined;
      if (!concrete?.startsWith('session:')) return false;
      try {
        const page = service.history(owner, { id: concrete.slice('session:'.length), tail: 1000 });
        return page.rows.some(row => row.kind === 'message' && row.message.role === 'user' &&
          row.message.requestId === message.id && (!formalOwner(message) || row.message.text === message.text));
      } catch { return false; }
    },
    validateReply({ original, target }) {
      const { hub, project } = original;
      const wi = service.store.sessions.get(sessionIDOf(target) ?? '')?.butler?.wi;
      const run = hub !== undefined && project !== undefined ? runForWi({ hub, project }, wi)?.run : undefined;
      if (run?.status === 'done' || run?.status === 'fail') throw new PfError('CORE-409', '票已结束');
      if (memberFor(target)) return;
      if (!target.startsWith('session:')) return;
      const id = target.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session && !viewOf(id)) throw new PfError('CORE-404', 'Reply target instance not found.');
      if (session?.kind === 'workflow') throw new PfError('CORE-404', 'Reply target instance not found.');
    } });
  const office = createPostOffice({ state: options.state, mailbox, log,
    agents(profile) {
      const connection = hubs.get(profile);
      if (!connection?.projectsAt) return undefined;
      return [...service.store.sessions.values()].flatMap(session => {
        if (session.kind || session.dispatch || session.archived || workspaceState(session.cwd) !== 'active') return [];
        const projects = connection.projectsAt!(session.cwd);
        if (!projects.length) return [];
        const { name, auto } = calledBy(session), model = session.requested?.model;
        return [{ id: session.id, projects, ...(name && { name }), ...(auto && { auto_name: auto }), ...(session.public && { public: true }),
          harness: session.harness, ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
          last_active_at: new Date(service.store.lastMessageAt(session)).toISOString() }];
      });
    },
    butler(profile, wi) {
      const connection = hubs.get(profile), run = connection && runOf(connection, wi);
      if (!connection) return undefined;
      // A ticket this host let go of may run on another one: AIHub knows.
      if (connection.claims?.sessionID(wi) === undefined) return run?.status === 'done' ? 'ended' : undefined;
      if (!run || returnedToDraft(run)) {
        const project = connection.claims.projectOf?.(wi);
        return project === undefined ? undefined : butlerAddress({ hub: profile, project });
      }
      const { butler } = connection.guard.members(wi);
      return run.status === 'done' || run.status === 'fail' ? 'ended' : butler ? `session:${butler}` : undefined;
    } });
  const drafts = createDrafts({ state: options.state, log,
    session(id) {
      const session = service.store.sessions.get(id);
      if (!session || session.kind || session.dispatch || session.archived || workspaceState(session.cwd) !== 'active') return undefined;
      const { name, auto } = calledBy(session);
      return name ?? auto ?? '新会话';
    },
    image: async (profile, message, image, signal) => hub(profile).client.getMessageImage(message, image, { signal }),
    ask(id, { sendId, question, wanted, entered }) {
      let answering = false;
      async function run() {
        let ready: Awaited<ReturnType<typeof question>> | undefined;
        for (;;) {
          const session = service.store.sessions.get(id);
          if (!session || !wanted()) return;
          if (session.archived) throw new PfError('', '会话已归档。');
          const free = service.hostFor(session).openingAvailable();
          if (free && !ready) {
            ready = await question();
            // Meanwhile the draft may have been stopped, or the session begun something else.
            continue;
          }
          const admitted = ready && service.admit({ id, ...ready, sendId, source: 'user' });
          const result = admitted instanceof Promise ? await admitted : admitted;
          if (result?.outcome === 'refused') throw new PfError('', result.detail ?? result.reason);
          if (result?.outcome === 'accepted') {
            // The reply may take hours: its images are not held meanwhile.
            ready = undefined;
            answering = true;
            try {
              await result.turn.submitted;
              entered();
              return await result.turn.done;
            } finally { answering = false; }
          }
          // The session is busy: the message waits here for its end.
          await new Promise<void>(resolve => {
            const off = service.onAvailable(id, 'user', () => { off(); resolve(); });
          });
        }
      }
      return { ended: run(), async stop() { if (answering) await service.hosts.get(id)?.abort(); } };
    },
    changed: ({ id, state }) => { bus.publish(topics.drafts, 'draft.changed', { id, state }); } });
  const directory = createDirectory(() => {
    // Each lookup reads config.toml, and the sessions share a few directories.
    const places = new Map<string, { workspace?: string; state: ReturnType<typeof workspaceState> }>();
    const sessionRows = [...service.store.sessions.values()].map(session => {
      let place = places.get(session.cwd);
      if (!place) places.set(session.cwd, place = { workspace: options.workspaces?.of(session.cwd), state: workspaceState(session.cwd) });
      const { workspace, state } = place;
      const model = session.requested?.model;
      return {
        id: session.id, harness: session.harness, cwd: session.cwd,
        ...(session.title && { title: session.title }),
        ...(session.archived && { archived: true }),
        // What runs now: the flag on disk also stays set for a turn the host's stop cut off.
        inFlight: service.hosts.get(session.id)?.status().running === true,
        ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
        lastActiveAt: new Date(service.store.lastMessageAt(session)).toISOString(),
        ...(workspace && { workspace }),
        workspaceState: state,
        ...(session.butler && { butler: session.butler }),
        ...(session.dispatch && { dispatch: session.dispatch }),
        ...(session.kind && { kind: session.kind }),
      };
    });
    const contributions = [...hubs.values()].map(connection => connection.directory());
    return {
      sessions: sessionRows,
      mappings: contributions.flatMap(contribution => contribution.mappings ?? []),
      executions: contributions.flatMap(contribution => contribution.executions ?? []),
      butlers: contributions.flatMap(contribution => contribution.butlers ?? []),
    };
  });
  const sources = bindEventSources(bus, { guard: profile => hub(profile).guard, slots, sessions: service, principal: owner });
  async function reconcile() {
    await Promise.all([...hubs.values()].map(connection => connection.reconcile().catch(error => log(errorText(error)))));
    await mailbox.recover().catch(error => log(errorText(error)));
  }
  return { recheckTicket(profile: string, wi: string) { const connection = hubs.get(profile); if (connection) recheckTicket(profile, connection, wi); },
    bus, sessions: service, slots, mailbox, directory, office, drafts, sessionNamed, hub, hubs, sources, reconcile, log,
    bindExecutionCell(profile: string, cell: FormalCell) { formalCells.set(profile, cell); },
    unbindExecutionCell(profile: string) { formalCells.delete(profile); },
    async replyOwnerAnswer({ scope, mail, text }: { scope: Project; mail: Message; text: string }) {
      if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
      const id = `reply:${mail.id}`;
      const message: Message = { id, from: 'owner', to: mail.from as Message['to'], text, at: new Date().toISOString(),
        read: true, status: 'delivered', hub: scope.hub, project: scope.project, scope, source: 'user',
        ...(mail.ref && { ref: mail.ref }), ...(mail.ref?.wi && { workItem: mail.ref.wi }),
        ...(mail.ref?.step && { step: mail.ref.step }) };
      await persistFormal({ scope, message });
      await mailbox.ingest(message);
      return { id };
    },
    disabled: (_cwd: string) => false, workspaceState, threshold: () => 600_000,
    available: async (harness: Harness, use: HarnessUse = 'butler') => {
      if (useRefusal(harness, use, options.facts)) return false;
      try { return await options.adapters[harness]?.available() ?? false; } catch { return false; }
    },
    catalog: async (harness: Harness, cwd: string) => {
      try { return await options.adapters[harness]?.catalog?.(cwd) ?? null; } catch { return null; }
    },
    handbook: undefined as ReturnType<typeof butlerPf>['handbook'] | undefined };
}
export type StationServices = ReturnType<typeof stationServices>;
