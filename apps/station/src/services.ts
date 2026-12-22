import type { projectDrivers } from '@polyforge/execution';
import type { AihubClient } from '@polyforge/hub';
import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, ownerAnswers, recordOwnerAnswer, ticketOpen, type Guard, type LedgerEntry, type Run, type runTools } from '@polyforge/execution';
import { createDirectory, createDirectReplies, createMailbox, deliveryText, formalOwner, sameDispatch, sessionIDOf, type DirectoryContribution, type LocalAddress, type MailDispatch, type MailNetwork, type MemberMailboxPort, type Message, type Project } from '@polyforge/messaging';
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
  hub?: string;
  machine: string;
  guard: Guard;
  turnLimits(): TurnLimits;
  projects: ReturnType<typeof projectDrivers>;
  tools: ReturnType<typeof runTools>;
  activityRows(): import('@polyforge/contract/host').api.MachineLiveJob[];
  network(project: string): MailNetwork | undefined;
  projectOf(session: string, machine?: string): string | undefined;
  directory(): DirectoryContribution;
  memberMailbox?: MemberMailboxPort;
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
  const watchedGuards = new WeakSet<object>();
  const seenRuns = new Map<string, { status: Run['status']; tool?: string; session?: string; seq: number }>();
  class HubMap extends Map<string, Connected> {
    override set(profile: string, connection: Connected) {
      const result = super.set(profile, connection);
      watchConnection(profile, connection);
      return result;
    }
  }
  const hubs = new HubMap();
  const cellFor = (profile: string): FormalCell | undefined => formalCells.get(profile) ?? hubs.get(profile);
  const waking = new Map<string, Set<string>>();
  const wakingPromises = new Map<string, Promise<void>>();
  const mailPrefaces = new Map<string, string>();
  const storageOf = (value: string) => {
    const match = /^agent:([^@/]+)@localhost$/.exec(value);
    return match ? `session:${match[1]}` : value;
  };
  const fixedStepAddress = (connection: Connected, wi: string, step: string): LocalAddress | undefined => {
    const id = connection.guard.members?.(wi)?.agents?.[step];
    return id ? `session:${id}` as LocalAddress : undefined;
  };
  function viewOf(id: string) {
    for (const [profile, connection] of hubs) {
      const view = connection.guard.view?.(id);
      if (view) return { profile, connection, view };
    }
  }
  function runOf(profile: string, connection: Connected, wi: string) {
    return connection.guard.list().find(run => run.wi === wi);
  }
  function butlerSessionID(profile: string, connection: Connected, run: Run): string | undefined {
    const row = connection.projects?.rowFor?.(run.lane.project, run.wi);
    const id = row?.view?.().sessionId;
    if (id) return id;
    return [...service.store.sessions.values()]
      .filter(session => session.kind === 'butler' && !session.archived && session.butler?.project === run.lane.project &&
        (session.butler?.wi ?? undefined) === run.wi && (session.butler?.cell === profile || connection.hub === session.butler?.cell))
      .sort((a, b) => (b.butler?.generation ?? 0) - (a.butler?.generation ?? 0))[0]?.id;
  }
  function ticketInfo(profile: string, connection: Connected, run: Run) {
    const members = connection.guard.members?.(run.wi) ?? { agents: {}, butler: '', woken: {} };
    const steps = new Map<LocalAddress, string>();
    for (const [step, id] of Object.entries(members.agents)) steps.set(`session:${id}` as LocalAddress, step);
    const butlerFixed = members.butler ? `session:${members.butler}` as LocalAddress : undefined;
    const butler = butlerSessionID(profile, connection, run);
    const senders = new Set<string>(steps.keys());
    if (butlerFixed) senders.add(butlerFixed);
    if (butler) senders.add(`session:${butler}`);
    return { members, steps, butlerFixed, butler, senders };
  }
  function memberFor(address: LocalAddress) {
    for (const connection of hubs.values()) {
      const found = connection.memberMailbox?.resolve?.(address);
      if (found) return found;
    }
    if (!address.startsWith('session:')) return undefined;
    const id = address.slice('session:'.length);
    for (const [profile, connection] of hubs) {
      for (const run of connection.guard.list()) {
        const members = connection.guard.members?.(run.wi);
        if (!members) continue;
        for (const [step, fixed] of Object.entries(members.agents)) {
          if (fixed !== id) continue;
          const session = run.step === step && run.session ? run.session : members.woken[step]?.session;
          return { kind: 'step' as const, wi: run.wi, session: session ? `session:${session}` as LocalAddress : undefined };
        }
        if (members.butler === id) {
          const session = butlerSessionID(profile, connection, run);
          return { kind: 'butler' as const, wi: run.wi,
            target: (session ? `session:${session}` : `butler:${profile}/${run.lane.project}`) as LocalAddress };
        }
      }
    }
    return undefined;
  }
  function senderLabel(profile: string, connection: Connected, run: Run, info: ReturnType<typeof ticketInfo>, message: Message) {
    const from = storageOf(String(message.from));
    if (info.steps.has(from as LocalAddress)) return info.steps.get(from as LocalAddress);
    if (from === info.butlerFixed || (info.butler && from === `session:${info.butler}`)) return 'butler';
    if (!from.startsWith('session:')) return undefined;
    const id = from.slice('session:'.length);
    const session = service.store.sessions.get(id);
    if (session?.butler && (session.butler.wi ?? undefined) === run.wi && session.butler.project === run.lane.project) return 'butler';
    const view = connection.guard.view?.(id);
    if (view?.wi === run.wi) return view.step;
    return undefined;
  }
  function isStepAwake(connection: Connected, run: Run, step: string, info: ReturnType<typeof ticketInfo>) {
    if (run.step === step && run.session && run.awaiting === 'session') return true;
    const woken = info.members.woken[step];
    return Boolean(woken?.live && service.hosts.has(woken.session));
  }
  function isWaking(wi: string, step: string) { return waking.get(wi)?.has(step) === true; }
  function ticketWaking(wi: string) { return (waking.get(wi)?.size ?? 0) > 0; }
  function pendingAddresses(info: ReturnType<typeof ticketInfo>, step: string, session?: string) {
    const addresses: LocalAddress[] = [];
    const fixed = [...info.steps.entries()].find(([, name]) => name === step)?.[0];
    if (fixed) addresses.push(fixed);
    if (session) addresses.push(`session:${session}` as LocalAddress);
    return addresses;
  }
  function pendingForStep(info: ReturnType<typeof ticketInfo>, step: string, session?: string) {
    const addresses = pendingAddresses(info, step, session);
    if (!addresses.length) return [];
    return mailbox.pending?.(addresses) ?? [];
  }
  function ticketPendingMemberMail(profile: string, connection: Connected, run: Run, info: ReturnType<typeof ticketInfo>) {
    const pending = mailbox.pending?.() ?? [];
    return pending.filter(({ message }) => {
      if (message.notice || message.source === 'system') return false;
      const from = senderLabel(profile, connection, run, info, message);
      if (!from) return false;
      const wi = message.workItem ?? message.ref?.wi;
      if (wi !== undefined && wi !== run.wi) return false;
      const to = storageOf(String(message.to));
      return info.senders.has(to) || info.steps.has(to as LocalAddress) ||
        (from !== undefined && (wi === run.wi || info.senders.has(storageOf(String(message.from)))));
    });
  }
  function ticketSomeoneReplying(profile: string, connection: Connected, run: Run, info: ReturnType<typeof ticketInfo>, self: string) {
    const ids = new Set<string>();
    if (run.session) ids.add(run.session);
    for (const woken of Object.values(info.members.woken)) if (woken.live) ids.add(woken.session);
    if (info.butler) ids.add(info.butler);
    for (const id of ids) {
      if (id === self) continue;
      if (service.hosts.get(id)?.status().running) return true;
    }
    return false;
  }
  function stayRound(id: string): boolean {
    const found = viewOf(id);
    if (!found) return false;
    const { profile, connection, view } = found;
    const run = runOf(profile, connection, view.wi);
    if (!run || run.status !== 'active') return false;
    const info = ticketInfo(profile, connection, run);
    const own = pendingForStep(info, view.step, id);
    if (view.round === 0) return own.length > 0 || isWaking(run.wi, view.step);
    const ownMember = own.some(({ message }) => senderLabel(profile, connection, run, info, message) !== undefined);
    if (ownMember || isWaking(run.wi, view.step)) return true;
    return ticketSomeoneReplying(profile, connection, run, info, id) || ticketWaking(run.wi) ||
      ticketPendingMemberMail(profile, connection, run, info).length > 0;
  }
  function sessionLimits(id: string): TurnLimits {
    const base = typeof options.limits === 'function' ? options.limits(id) : options.limits ?? {};
    for (const connection of hubs.values()) {
      const view = connection.guard.view?.(id);
      if (!view) continue;
      const conn = connection.turnLimits?.() ?? {};
      if (view.round > 0) return conn;
      const merged: TurnLimits = { ...conn };
      for (const key of ['silenceWindowMs', 'toolWindowMs', 'modelErrorGraceMs', 'stallWindowMs'] as const) {
        if (base[key] !== undefined) merged[key] = base[key];
      }
      if (base.stepTimeoutMs !== undefined) merged.stepTimeoutMs = base.stepTimeoutMs;
      else delete merged.stepTimeoutMs;
      return merged;
    }
    return base;
  }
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
  const workspaceState = (cwd: string): 'active' | 'disabled' | 'deleted' => {
    if (options.workspaces?.deletedAt(cwd)) return 'deleted';
    if (options.workspaces?.disabledAt(cwd)) return 'disabled';
    return 'active';
  };
  const service = sessions({ ...options, limits: sessionLimits, stayRound: options.stayRound ?? stayRound,
    takeNextForDispatch: options.takeNextForDispatch ?? takeNextForDispatch,
    publish(topic, kind, data) {
      bus.publish(topic, kind, data);
      const id = topic.slice('session/'.length);
      if (kind === 'session.row') {
        mailbox.sessionRow(id, data);
        if (data.type === 'agent_settled' || data.type === 'prompt_done') recheckForSession(id);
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
            .finally(() => void recheckTicket(profile, connection, run.wi));
        } else {
          bus.publish(topics.run(profile, run.wi), kind, { ...data, wi: run.wi, ...(located && { step: located.view.step }) });
          if (located?.view.round === 0 && (kind === 'step.overtime' || kind === 'step.stalled')) {
            void Promise.resolve(tools?.ended?.(id, String(data.cause ?? kind))).catch(error => log(errorText(error)))
              .finally(() => void recheckTicket(profile, connection, run.wi));
          }
        }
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
  function watchConnection(profile: string, connection: Connected) {
    const guard = connection.guard;
    if (!guard || typeof guard.onChange !== 'function' || !guard.view || watchedGuards.has(guard)) return;
    watchedGuards.add(guard);
    guard.onChange(event => {
      const key = `${profile}\0${event.wi}`;
      if ('removed' in event) { seenRuns.delete(key); return; }
      const prev = seenRuns.get(key);
      seenRuns.set(key, { status: event.status, ...(event.tool && { tool: event.tool }), ...(event.session && { session: event.session }), seq: event.seq });
      if (!prev) return;
      const toolDone = Boolean(prev.tool && !event.tool);
      const resumed = prev.status !== 'active' && event.status === 'active';
      if (toolDone || resumed) void recheckTicket(profile, connection, event.wi);
    });
  }
  function recheckForSession(id: string) {
    const session = service.store.sessions.get(id);
    if (!session?.butler || session.butler.wi === undefined) return;
    const connection = hubs.get(session.butler.cell);
    if (connection) void recheckTicket(session.butler.cell, connection, session.butler.wi);
  }
  async function settleAfterWake(connection: Connected, profile: string, wi: string, step: string, session: string) {
    const view = connection.guard.view?.(session);
    if (!view || view.round !== 0) return;
    const run = runOf(profile, connection, wi);
    if (!run) return;
    const info = ticketInfo(profile, connection, run);
    if (info.members.woken[step]?.session !== session || !info.members.woken[step]?.live) return;
    const pending = pendingForStep(info, step, session);
    const running = service.hosts.get(session)?.status().running === true;
    if (!pending.length && !running) {
      await connection.tools?.ended?.(session, 'ended_without_result');
    }
  }
  function startWake(connection: Connected, profile: string, wi: string, step: string, from: string) {
    if (!connection.tools?.wake) return;
    const key = `${wi}\0${step}`;
    if (wakingPromises.has(key)) return;
    let steps = waking.get(wi);
    if (!steps) { steps = new Set(); waking.set(wi, steps); }
    steps.add(step);
    const promise = (async () => {
      try {
        const result = await connection.tools.wake({ wi, step, from });
        if ((result?.state === 'started' || result?.state === 'awake') && result.session) {
          await settleAfterWake(connection, profile, wi, step, result.session);
        }
      } catch (error) {
        log(`wake ${wi}/${step}: ${errorText(error)}`);
        const fixed = fixedStepAddress(connection, wi, step);
        if (fixed) await mailbox.failPending?.(fixed, errorText(error)).catch(err => log(errorText(err)));
      }
    })().finally(() => {
      wakingPromises.delete(key);
      steps!.delete(step);
      if (!steps!.size) waking.delete(wi);
      void recheckTicket(profile, connection, wi);
    });
    wakingPromises.set(key, promise);
  }
  async function recheckTicket(profile: string, connection: Connected, wi: string) {
    try {
      const run = runOf(profile, connection, wi);
      if (!run || run.status !== 'active' || run.tool) return;
      const info = ticketInfo(profile, connection, run);
      for (const step of info.steps.values()) {
        if (isStepAwake(connection, run, step, info) || isWaking(wi, step)) continue;
        const sessionId = run.step === step && run.session ? run.session : info.members.woken[step]?.session;
        const addresses = pendingAddresses(info, step, sessionId);
        const pending = mailbox.pending?.(addresses) ?? [];
        const eligible = pending.find(({ message }) => senderLabel(profile, connection, run, info, message) !== undefined);
        if (!eligible) continue;
        const from = senderLabel(profile, connection, run, info, eligible.message) ?? 'butler';
        startWake(connection, profile, wi, step, from);
      }
      const ids = new Set<string>();
      if (run.session) ids.add(run.session);
      for (const woken of Object.values(info.members.woken)) if (woken.live) ids.add(woken.session);
      for (const id of ids) service.reconsider(id);
    } catch (error) {
      log(`recheck ${profile}/${wi}: ${errorText(error)}`);
    }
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
    const located = viewOf(input.id);
    const run = located ? runOf(located.profile, located.connection, located.view.wi) : undefined;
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
    const afterRun = after ? runOf(after.profile, after.connection, after.view.wi) : undefined;
    if (!after || !afterRun || afterRun.status !== 'active' || after.view.round !== current.round || after.view.step !== current.step ||
        (woken && (!!afterRun.tool || after.view.session !== input.id))) {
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
  function fixedStepOf(session: string): LocalAddress | undefined {
    for (const connection of hubs.values()) {
      const found = connection.memberMailbox?.fixedStep?.(session);
      if (found) return found;
    }
    for (const [profile, connection] of hubs) {
      const view = connection.guard.view?.(session);
      if (view) {
        const fixed = connection.guard.members?.(view.wi)?.agents?.[view.step];
        if (fixed) return `session:${fixed}` as LocalAddress;
      }
      for (const run of connection.guard.list()) {
        const change = connection.guard.ledger?.(run.wi)?.findLast(({ change }) =>
          change.kind === 'step.started' && change.session === session)?.change;
        if (change?.kind === 'step.started') {
          const fixed = connection.guard.members?.(run.wi)?.agents?.[change.step];
          if (fixed) return `session:${fixed}` as LocalAddress;
        }
      }
      void profile;
    }
    return undefined;
  }
  const mailbox = createMailbox({ state: options.state, bus, projectOf,
    members: { fixedStep: fixedStepOf, resolve: address => memberFor(address) },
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
      const located = viewOf(id);
      if (located) {
        const run = runOf(located.profile, located.connection, located.view.wi);
        if (run?.status === 'active') return { step: located.view.step, round: located.view.round, session: id };
      }
      const session = service.store.sessions.get(id);
      if (session?.butler) {
        const current = butlerSessionFor({ hub: session.butler.cell, project: session.butler.project }, session.butler.wi);
        const row = hubs.get(session.butler.cell)?.projects.rowFor(session.butler.project, session.butler.wi);
        if (current?.id === id && row?.view().sessionId === id) return { session: id, generation: session.butler.generation };
      }
      const found = runForSession(id);
      if (found && found.run.status === 'active' && found.run.awaiting === 'session' && found.run.session === id) {
        return { step: found.run.step, round: found.run.round, session: id };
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
    async admitMail({ address, message, onBoundary, preface }) {
      const formal = formalOwner(message);
      const lead = preface ?? mailPrefaces.get(message.id);
      if (preface) mailPrefaces.set(message.id, preface);
      let target: LocalAddress = address;
      const member = memberFor(address);
      if (member) {
        let locatedRun: { profile: string; connection: Connected; run: Run } | undefined;
        for (const [profile, connection] of hubs) {
          if (message.hub && profile !== message.hub && connection.hub && connection.hub !== message.hub) continue;
          const run = connection.guard.list().find(row => row.wi === member.wi &&
            (message.project === undefined || row.lane.project === message.project));
          if (run) { locatedRun = { profile, connection, run }; break; }
        }
        if (!locatedRun) {
          if (hubs.size === 0 || !message.hub) return { outcome: 'deferred', reason: 'connections-starting', wait: false };
        } else if (member.kind === 'step') {
          const { profile, connection, run } = locatedRun;
          const info = ticketInfo(profile, connection, run);
          const step = info.steps.get(storageOf(address) as LocalAddress);
          if (!step) return { outcome: 'failed', reason: 'not-a-member' };
          if (run.status === 'done' || run.status === 'fail') return { outcome: 'failed', reason: 'ticket-ended' };
          if (run.status !== 'active') return { outcome: 'deferred', reason: 'ticket-not-active', wait: false };
          if (run.tool) return { outcome: 'deferred', reason: 'tool-running', wait: false };
          let sessionId = member.session ? member.session.slice('session:'.length) : undefined;
          if (sessionId) {
            const view = connection.guard.view?.(sessionId);
            const woken = view?.round === 0 ? info.members.woken[view.step] : undefined;
            if (view?.round === 0 && (!woken?.live || woken.session !== sessionId || !service.hosts.has(sessionId))) sessionId = undefined;
            if (!view && sessionId && !service.hosts.has(sessionId)) sessionId = undefined;
          }
          if (!sessionId) {
            const from = senderLabel(profile, connection, run, info, message);
            if (from) {
              startWake(connection, profile, run.wi, step, from);
              return { outcome: 'deferred', reason: 'member-wake', wait: false };
            }
            return { outcome: 'deferred', reason: 'member-not-awake', wait: false };
          }
          target = `session:${sessionId}` as LocalAddress;
        } else {
          const { run } = locatedRun;
          if (run.status === 'done' || run.status === 'fail') return { outcome: 'failed', reason: 'ticket-ended' };
          if (!member.target.startsWith('session:')) return { outcome: 'deferred', reason: 'butler-not-ready', wait: false };
          target = member.target;
        }
      }
      if (!target.startsWith('session:')) return { outcome: 'failed', reason: 'not-a-session' };
      const id = target.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session) {
        if (member) return { outcome: 'failed', reason: 'session-not-found' };
        return { outcome: 'failed', reason: 'session-not-found' };
      }
      if (session.kind === 'workflow') return { outcome: 'failed', reason: 'session-workflow' };
      if (session.archived) return { outcome: 'failed', reason: 'session-archived' };
      const workspace = workspaceState(session.cwd);
      if (workspace !== 'active') return { outcome: 'failed', reason: `workspace-${workspace}` };
      if (session.dispatch === 'step') {
        const located = viewOf(id);
        const foundRun = located ? runOf(located.profile, located.connection, located.view.wi) : undefined;
        const found = located && foundRun ? { profile: located.profile, connection: located.connection,
          run: foundRun, view: located.view } : undefined;
        const boundaryOnly = protocolOf(session) === 'acp';
        const woken = found?.view.round === 0;
        if (!woken && !found && !service.hosts.has(id)) {
          const hub = message.hub;
          if (hub !== undefined ? !hubs.has(hub) : hubs.size === 0) {
            return { outcome: 'deferred', reason: 'connections-starting', wait: false };
          }
        }
        if (woken && found?.run) {
          if (found.run.status === 'done' || found.run.status === 'fail') return { outcome: 'failed', reason: 'ticket-ended' };
          if (found.run.status !== 'active') return { outcome: 'deferred', reason: 'ticket-not-active', wait: false };
          if (found.run.tool) return { outcome: 'deferred', reason: 'tool-running', wait: false };
          const info = ticketInfo(found.profile, found.connection, found.run);
          const live = info.members.woken[found.view.step];
          if (!live?.live || live.session !== id || !service.hosts.has(id)) {
            const from = senderLabel(found.profile, found.connection, found.run, info, message);
            if (from) {
              startWake(found.connection, found.profile, found.run.wi, found.view.step, from);
              return { outcome: 'deferred', reason: 'member-wake', wait: false };
            }
            return { outcome: 'deferred', reason: 'member-not-awake', wait: false };
          }
        } else if (found?.run && !formal) {
          if (found.run.status === 'done' || found.run.status === 'fail') return { outcome: 'failed', reason: 'dispatch-ended' };
          if (found.run.status !== 'active') return { outcome: 'deferred', reason: 'ticket-not-active', wait: false };
          if (found.run.tool) return { outcome: 'deferred', reason: 'tool-running', wait: false };
        }
        const waiting = found ?? (formal && message.toDispatch ? (() => {
          const wi = message.workItem ?? message.ref?.wi;
          const scope = message.hub !== undefined && message.project !== undefined
            ? { hub: message.hub, project: message.project } : message.scope;
          return wi && scope ? runForWi(scope, wi) : undefined;
        })() : undefined);
        if (!found || found.run.status !== 'active' ||
            (found.view.round > 0 && (found.run.awaiting !== 'session' || found.run.session !== id)) ||
            (found.view.round === 0 && found.run.session === id)) {
          if (formal && waiting && waiting.run.status === 'active' && waiting.run.awaiting === 'butler' &&
              restartResume(waiting.connection.guard, waiting.run, message, id)?.ended) {
            return { outcome: 'deferred', reason: 'dispatch-restart', wait: false };
          }
          if (woken) return { outcome: 'deferred', reason: 'member-not-awake', wait: false };
          return { outcome: 'failed', reason: 'dispatch-ended' };
        }
        if (!service.hosts.has(id)) return { outcome: 'failed', reason: 'dispatch-ended' };
        const view = found.view;
        const current: MailDispatch = { step: view.step, round: view.round, session: id };
        if (message.toDispatch && !sameDispatch(message.toDispatch, current)) {
          const chain = restartResume(found.connection.guard, found.run, message, id);
          if (!chain || chain.ended) return { outcome: 'failed', reason: 'dispatch-ended' };
          if (boundaryOnly && onBoundary) {
            const dispatch = dispatchKey(found.profile, found.run.wi, view.step, view.round, id);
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
            if (result === 'queued') { mailPrefaces.delete(message.id); return { outcome: 'accepted', queued: true }; }
            if (typeof result === 'object' && result.accepted === true) { mailPrefaces.delete(message.id); return { outcome: 'accepted' }; }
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
          const text = lead && !formal ? `${lead}\n${deliveryText(message)}` : deliveryText(message);
          const host = service.hosts.get(id);
          if (host?.status().running) {
            const mode = session.harness === 'pi' ? 'followUp' : 'steer';
            const result = await service.admit({ id, text, sendId: message.id, source, mode });
            if (result.outcome === 'accepted') { mailPrefaces.delete(message.id); return { outcome: 'accepted', queued: true }; }
            if (result.outcome === 'deferred') return { outcome: 'deferred', reason: result.reason, wait: true };
            if (/turn-busy|turn-starting|turn-stopping|turn-ended|session-busy|lifecycle|steer-not-ready|self-started|compacting/i.test(result.reason)) {
              return { outcome: 'deferred', reason: result.reason, wait: true };
            }
            return { outcome: 'failed', reason: result.reason };
          }
          try {
            const result = await service.deliver(owner, { id, text, sendId: message.id, source });
            if (result === 'queued') { mailPrefaces.delete(message.id); return { outcome: 'accepted', queued: true }; }
            if (typeof result === 'object' && result.accepted === true) { mailPrefaces.delete(message.id); return { outcome: 'accepted' }; }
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
        const text = lead ? `${lead}\n${deliveryText(message)}` : deliveryText(message);
        const result = await service.admit({ id, text, sendId: message.id, source });
        if (result.outcome === 'accepted') {
          try { await result.turn.submitted; } catch (error) {
            return { outcome: 'failed', reason: error instanceof PfError ? error.detail : errorText(error) };
          }
          mailPrefaces.delete(message.id);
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
    validateReply({ target }) {
      if (memberFor(target)) return;
      if (!target.startsWith('session:')) return;
      const id = target.slice('session:'.length);
      const session = service.store.sessions.get(id);
      if (!session && !viewOf(id)) throw new PfError('CORE-404', 'Reply target instance not found.');
      if (session?.kind === 'workflow') throw new PfError('CORE-404', 'Reply target instance not found.');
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
