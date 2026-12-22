import type { projectDrivers } from '@polyforge/execution';
import type { AihubClient } from '@polyforge/hub';
import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, ownerAnswers, recordOwnerAnswer, ticketOpen, type Guard, type LedgerEntry, type Run, type runTools } from '@polyforge/execution';
import { createDirectory, createDirectReplies, createMailbox, deliveryText, formalOwner, sameDispatch, sessionIDOf, type DirectoryContribution, type MailDispatch, type MailNetwork, type Message, type Project } from '@polyforge/messaging';
import type { TeamSendRequest } from '@polyforge/messaging/station';
import { sessions, useRefusal, type Harness, type SessionOptions, type TurnLimits } from '@polyforge/session/service';
import type { HarnessUse } from '@polyforge/contract';
import { defaultMaxConcurrentJobs } from '@polyforge/settings';
import { errorText, PfError } from '@polyforge/kernel';
import { bindEventSources } from './events.ts';

export const owner = { kind: 'user' } as const;
export type FormalCell = {
  root: string;
  guard?: { list(): Array<{ wi: string; lane?: unknown }>; ledger?(wi: string): LedgerEntry[] };
  ownerAnswerRecorded?(wi: string): void;
};
export interface Connected {
  root: string;
  client: AihubClient;
  machine: string;
  guard: Guard;
  turnLimits(): TurnLimits;
  projects: ReturnType<typeof projectDrivers>;
  tools: ReturnType<typeof runTools>;
  activityRows(): import('@polyforge/contract/host').api.MachineLiveJob[];
  network(project: string): MailNetwork | undefined;
  projectOf(session: string, machine?: string): string | undefined;
  directory(): DirectoryContribution;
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
  const hubs = new Map<string, Connected>();
  const formalCells = new Map<string, FormalCell>();
  const cellFor = (profile: string): FormalCell | undefined => formalCells.get(profile) ?? hubs.get(profile);
  const slots = new Slots({ job: jobs, task: jobs, heavy: 1 }, bus);
  function hub(profile: string) {
    const connected = hubs.get(profile);
    if (!connected) throw new PfError('DAEMON-404', `No serving connection for ${profile}`);
    return connected;
  }
  function projectOf(id: string, machine?: string): Project | undefined {
    for (const [hub, connection] of hubs) {
      const project = connection.projectOf(id, machine);
      if (project) return { hub, project };
    }
  }
  function limits(id: string) {
    for (const connection of hubs.values()) {
      if (connection.guard.list().some(run => run.session === id)) return connection.turnLimits();
    }
    return typeof options.limits === 'function' ? options.limits(id) : options.limits ?? {};
  }
  const workspaceState = (cwd: string): 'active' | 'disabled' | 'deleted' => {
    if (options.workspaces?.deletedAt(cwd)) return 'deleted';
    if (options.workspaces?.disabledAt(cwd)) return 'disabled';
    return 'active';
  };
  const service = sessions({ ...options, limits,
    takeNextForDispatch: options.takeNextForDispatch ?? takeNextForDispatch,
    publish(topic, kind, data) {
      bus.publish(topic, kind, data);
      const id = topic.slice('session/'.length);
      if (kind === 'session.row') return mailbox.sessionRow(id, data);
      for (const [profile, { guard, tools }] of hubs) {
        const run = guard.list().find(run => run.session === id);
        if (!run) continue;
        if (kind === 'step.ended') void tools.ended(id, String(data.cause ?? 'exit')).catch(error => log(errorText(error)));
        else bus.publish(topics.run(profile, run.wi), kind, { ...data, wi: run.wi });
        break;
      }
    } });
  function protocolOf(session: { harness: Harness }): string {
    return (options.stepAdapters?.[session.harness] ?? options.adapters[session.harness])?.protocol ?? session.harness;
  }
  function runForSession(id: string) {
    for (const [profile, connection] of hubs) {
      const run = connection.guard.list().find(row => row.session === id);
      if (run) return { profile, connection, run };
    }
  }
  function runForWi(scope: Project, wi: string | undefined) {
    if (!wi) return;
    const connection = hubs.get(scope.hub);
    const run = connection?.guard.list().find(row => row.wi === wi && row.lane.project === scope.project);
    return run ? { connection: connection!, run } : undefined;
  }
  function butlerSessionFor(scope: Project, wi?: string) {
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
  async function takeNextForDispatch(input: { id: string; token: string; dispatch?: string }) {
    const found = runForSession(input.id);
    if (!found || found.run.status !== 'active' || found.run.awaiting !== 'session' || found.run.session !== input.id) {
      const stale = found ? { step: found.run.step, round: found.run.round, session: input.id } : undefined;
      await mailbox.expireDispatch(input.id, 'dispatch-ended', stale);
      return undefined;
    }
    const current: MailDispatch = { step: found.run.step, round: found.run.round, session: input.id };
    const key = dispatchKey(found.profile, found.run.wi, current.step!, current.round!, current.session!);
    if (input.dispatch !== undefined && input.dispatch !== key) return undefined;
    const brief = found.connection.tools.takeBrief(input.id, key);
    if (brief) return brief;
    const picked = await mailbox.takeForDispatch(input.id, current);
    if (!picked) return undefined;
    const after = runForSession(input.id);
    if (!after || after.run.status !== 'active' || after.run.session !== input.id ||
        after.run.step !== current.step || after.run.round !== current.round) {
      await mailbox.expireDispatch(input.id, 'dispatch-ended', current);
      return undefined;
    }
    return { text: formalOwner(picked) ? picked.text : deliveryText(picked), sendId: picked.id, dispatch: key };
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
  function persistFormal(input: { scope: Project; message: Message; run?: { wi: string; lane?: unknown }; reason?: string }) {
    const { scope, message, run, reason } = input;
    const cell = cellFor(scope.hub);
    const root = cell?.root;
    if (!root) return false;
    const wi = run?.wi ?? message.workItem ?? message.ref?.wi;
    if (!wi || !/^[A-Za-z0-9_.-]+$/.test(wi)) {
      throw new PfError('CORE-500', 'Cannot persist the owner answer without a work item.');
    }
    const found = run ?? cell?.guard?.list().find(row => row.wi === wi);
    const opened = !found && cell?.guard?.ledger?.(wi)[0]?.change;
    const written = recordOwnerAnswer(root, wi, { id: message.id, wi, project: message.project ?? scope.project,
      text: message.text, ...(message.by && { by: message.by }), at: message.at,
      ...(message.step && { step: message.step }),
      ...(message.dispatch?.round !== undefined && { round: message.dispatch.round }),
      ...(message.dispatch?.session && { session: message.dispatch.session }),
      ...(message.dispatch && { dispatch: message.dispatch }),
      ...(reason && { reason }), frozenLane: found?.lane ?? (opened && opened.kind === 'run.opened' ? opened.lane : null) });
    if (written) cell?.ownerAnswerRecorded?.(wi);
    return true;
  }
  const mailbox = createMailbox({ state: options.state, bus, projectOf,
    network: scope => hubs.get(scope.hub)?.network(scope.project),
    available: input => service.onAvailable(input.id, input.source, input.retry, false, input.steer === true),
    ticketOpen: ticketIsOpen,
    ticketButlerSession(id) {
      return service.store.sessions.get(id)?.butler?.wi !== undefined;
    },
    resolveButler(scope, opts) {
      const wi = opts?.wi;
      const connection = hubs.get(scope.hub);
      const fromSession = opts?.from?.startsWith('session:') ? service.store.sessions.get(opts.from.slice('session:'.length)) : undefined;
      const fromTicketButler = opts?.fromTicketButler === true || fromSession?.butler?.wi !== undefined;
      if (!fromTicketButler && wi && ticketIsOpen(scope, wi)) {
        const row = connection?.projects.rowFor(scope.project, wi);
        const sessionId = row?.view().sessionId;
        return sessionId ? `session:${sessionId}` as const : undefined;
      }
      const session = butlerSessionFor(scope);
      if (!session) return undefined;
      const row = connection?.projects.rowFor(scope.project);
      return row?.view().sessionId === session.id ? `session:${session.id}` as const : undefined;
    },
    dispatchOf(id) {
      const found = runForSession(id);
      if (found && found.run.status === 'active' && found.run.awaiting === 'session' && found.run.session === id) {
        return { step: found.run.step, round: found.run.round, session: id };
      }
      const session = service.store.sessions.get(id);
      if (session?.butler) {
        const current = butlerSessionFor({ hub: session.butler.cell, project: session.butler.project }, session.butler.wi);
        const row = hubs.get(session.butler.cell)?.projects.rowFor(session.butler.project, session.butler.wi);
        if (current?.id === id && row?.view().sessionId === id) return { session: id, generation: session.butler.generation };
      }
      return undefined;
    },
    machines: cell => {
      const connection = hubs.get(cell ?? 'default') ?? (cell ? undefined : hubs.size === 1 ? [...hubs.values()][0] : undefined);
      return connection ? [connection.machine] : [];
    },
    formalRoute({ run }) {
      const session = run.session ? service.store.sessions.get(run.session) : undefined;
      return run.status === 'active' && session?.dispatch === 'step' ? 'direct' : 'execution';
    },
    recordFormal({ scope, message, run, reason }) {
      if (!formalRoot(scope)) throw new PfError('CORE-409', 'Execution cell is not ready.');
      persistFormal({ scope, message, ...(run ? { run } : {}), ...(reason ? { reason } : {}) });
    },
    formalState({ scope, message }) {
      return formalState(scope, message);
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
      if (!address.startsWith('session:')) return { outcome: 'failed', reason: 'not-a-session' };
      const id = address.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session) return { outcome: 'failed', reason: 'session-not-found' };
      if (session.kind === 'workflow') return { outcome: 'failed', reason: 'session-workflow' };
      if (session.archived) return { outcome: 'failed', reason: 'session-archived' };
      const workspace = workspaceState(session.cwd);
      if (workspace !== 'active') return { outcome: 'failed', reason: `workspace-${workspace}` };
      const formal = formalOwner(message);
      if (session.dispatch === 'step') {
        const boundaryOnly = protocolOf(session) === 'acp';
        const found = runForSession(id);
        if (!found && !service.hosts.has(id)) {
          const hub = message.hub;
          if (hub !== undefined ? !hubs.has(hub) : hubs.size === 0) {
            return { outcome: 'deferred', reason: 'connections-starting', wait: false };
          }
        }
        const waiting = found ?? (formal && message.toDispatch ? (() => {
          const wi = message.workItem ?? message.ref?.wi;
          const scope = message.hub !== undefined && message.project !== undefined
            ? { hub: message.hub, project: message.project } : message.scope;
          return wi && scope ? runForWi(scope, wi) : undefined;
        })() : undefined);
        if (!service.hosts.has(id) || !found || found.run.status !== 'active' ||
            found.run.awaiting !== 'session' || found.run.session !== id) {
          if (formal && waiting && waiting.run.status === 'active' && waiting.run.awaiting === 'butler' &&
              restartResume(waiting.connection.guard, waiting.run, message, id)?.ended) {
            return { outcome: 'deferred', reason: 'dispatch-restart', wait: false };
          }
          return { outcome: 'failed', reason: 'dispatch-ended' };
        }
        const current: MailDispatch = { step: found.run.step, round: found.run.round, session: id };
        if (message.toDispatch && !sameDispatch(message.toDispatch, current)) {
          const chain = restartResume(found.connection.guard, found.run, message, id);
          if (!chain || chain.ended) return { outcome: 'failed', reason: 'dispatch-ended' };
          if (boundaryOnly && onBoundary) {
            const dispatch = dispatchKey(found.profile, found.run.wi, found.run.step, found.run.round, id);
            const opening = service.admit({ id, text: message.text, sendId: message.id, source: 'user', dispatch });
            const result = opening instanceof Promise ? await opening : opening;
            if (result.outcome === 'accepted') {
              // Arm the brief before a synchronous response can reach beforeSettle.
              onBoundary();
              await result.turn.submitted;
              return { outcome: 'accepted' };
            }
            if (result.outcome === 'refused') return { outcome: 'failed', reason: result.reason };
          }
        }
        if (boundaryOnly) return { outcome: 'deferred', reason: 'dispatch-boundary', wait: false };
        if (formal) {
          try {
            const result = await service.deliver(owner, { id, text: message.text, sendId: message.id, source: 'user' });
            if (result === 'queued') return { outcome: 'accepted', queued: true };
            if (typeof result === 'object' && result.accepted === true) return { outcome: 'accepted' };
            if (typeof result === 'object' && result.accepted === false && result.deferred) {
              return { outcome: 'deferred', reason: result.reason, wait: false };
            }
          } catch (error) {
            const detail = error instanceof PfError ? error.detail : errorText(error);
            const transient = transientMail(error);
            if (/not running/i.test(transient ?? '')) return { outcome: 'failed', reason: 'dispatch-ended' };
            if (transient) return { outcome: 'deferred', reason: transient,
              wait: /steer-not-ready|self-started|turn-busy|turn-starting|lifecycle|compacting/i.test(transient) };
            return { outcome: 'failed', reason: detail };
          }
        } else {
          const source = message.source === 'user' ? 'user' : 'agent';
          const mode = session.harness === 'pi' ? 'followUp' : 'steer';
          const result = await service.admit({ id, text: deliveryText(message), sendId: message.id, source, mode });
          if (result.outcome === 'accepted') return { outcome: 'accepted', queued: true };
          if (result.outcome === 'deferred') return { outcome: 'deferred', reason: result.reason, wait: true };
          if (/turn-busy|turn-starting|turn-stopping|turn-ended|session-busy|lifecycle|steer-not-ready|self-started|compacting/i.test(result.reason)) {
            return { outcome: 'deferred', reason: result.reason, wait: true };
          }
          return { outcome: 'failed', reason: result.reason };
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
      if (!address.startsWith('session:')) return false;
      try {
        const page = service.history(owner, { id: address.slice('session:'.length), tail: 1000 });
        return page.rows.some(row => row.kind === 'message' && row.message.role === 'user' &&
          row.message.requestId === message.id && (!formalOwner(message) || row.message.text === message.text));
      } catch { return false; }
    },
    validateReply({ target }) {
      if (!target.startsWith('session:')) return;
      const id = target.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session || session.kind === 'workflow') throw new PfError('CORE-404', 'Reply target instance not found.');
    } });
  const directReplies = createDirectReplies({ state: options.state, log,
    async deliver(record) {
      const id = sessionIDOf(record.agent);
      if (!id) return 'failed';
      const scope = projectOf(id);
      const message: Message = { id: `reply:${record.profile}:${record.owner}:${record.replyId}`, from: `user:${record.recipient}@aihub`,
        to: `session:${id}`, text: record.text, at: record.at, read: false, status: 'pending', source: 'user', replyTo: record.originalId,
        ...(scope && { hub: scope.hub, project: scope.project, scope }) };
      const outcome = await mailbox.ingest(message);
      return outcome === 'delivered' ? 'delivered' : outcome === 'resume' ? 'pending' : 'failed';
    },
    async failed(record) {
      await mailbox.ingest({ id: `failure:reply:${record.profile}:${record.owner}:${record.replyId}`, from: 'user:owner@localhost',
        to: 'user:owner@localhost', text: `自动回投失败：${record.agent} 不可用`, at: record.at,
        read: false, status: 'delivered', source: 'system', notice: true });
    } });
  const directory = createDirectory(() => {
    const sessionRows = [...service.store.sessions.values()].map(session => {
      const workspace = options.workspaces?.of(session.cwd);
      const model = session.requested?.model;
      const state = workspaceState(session.cwd);
      return {
        id: session.id, harness: session.harness, cwd: session.cwd,
        ...(session.title && { title: session.title }),
        ...(session.archived && { archived: true }),
        inFlight: session.inFlight,
        ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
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
  return { bus, sessions: service, slots, mailbox, directory, directReplies, hub, hubs, sources, reconcile, log,
    bindExecutionCell(profile: string, cell: FormalCell) { formalCells.set(profile, cell); },
    unbindExecutionCell(profile: string) { formalCells.delete(profile); },
    async replyOwnerAnswer({ scope, mail, text }: { scope: Project; mail: Message; text: string }) {
      if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
      const id = `reply:${mail.id}`;
      const message: Message = { id, from: 'owner', to: mail.from as Message['to'], text, at: new Date().toISOString(),
        read: true, status: 'delivered', hub: scope.hub, project: scope.project, scope, source: 'user',
        ...(mail.ref && { ref: mail.ref }), ...(mail.ref?.wi && { workItem: mail.ref.wi }),
        ...(mail.ref?.step && { step: mail.ref.step }) };
      persistFormal({ scope, message });
      await mailbox.ingest(message);
      return { id };
    },
    teamSend: undefined as undefined | ((input: TeamSendRequest) => Promise<unknown>),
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
