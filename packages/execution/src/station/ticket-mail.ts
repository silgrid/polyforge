import { isRunID, mailWait, reasonCode, RunsScope } from '@polyforge/contract';
import type { AihubClient } from '@polyforge/hub';
import { errorText, PfError } from '@polyforge/kernel';
import { deliveryText, formalOwner, sameDispatch, sessionIDOf, type DirectoryContribution, type LocalAddress, type MailboxPorts,
  type MailDispatch, type MemberMailboxPort, type Message, type Project, type createMailbox } from '@polyforge/messaging';
import type { Session, Sessions, TurnLimits } from '@polyforge/session/host';
import { clearsSteps, type Guard as RunGuard, type butlerSession, type speaking } from '@polyforge/workflow/host';
import type { Guard, LedgerEntry, Run, runTools } from '../index.ts';
import { ownerPaused } from './card-facts.ts';
import { ownerAnswers, recordOwnerAnswer } from './owner-answers.ts';
import type { projectDrivers } from './projects.ts';

const owner = { kind: 'user' } as const;

export type FormalCell = {
  root: string;
  guard?: { list(): Array<{ wi: string; lane?: unknown }>; ledger?(wi: string): LedgerEntry[] };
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
  speak: MailCell['speak'];
  projectOf(session: string): string | undefined;
  projectsAt?(cwd: string): string[];
  directory(): DirectoryContribution;
  memberMailbox?: MemberMailboxPort;
  placeCapsule?(wi: string): Promise<void>;
  ownerAnswerRecorded?(wi: string): void;
  reconcile(): Promise<void>;
  stop(): Promise<void>;
}
export type MailCell = Pick<Connected, 'memberMailbox' | 'turnLimits' | 'projectOf' | 'directory'> & {
  guard: RunGuard;
  tools: Pick<Connected['tools'], 'wake' | 'ended' | 'undelivered' | 'dispatched' | 'takeBrief'>;
  projects: { rowFor(project: string, wi: string): Pick<ReturnType<typeof butlerSession>, 'pair' | 'view' | 'attach' | 'restart'> | undefined };
  answering?(wi: string): boolean;
  speak: ReturnType<typeof speaking>['speak'];
};

function restartResume(guard: RunGuard, run: Run, message: Message, session: string) {
  if (!formalOwner(message) || !message.toDispatch || !run.step || (message.workItem ?? message.ref?.wi) !== run.wi) return undefined;
  const dispatch = message.toDispatch;
  if (dispatch.session !== session || dispatch.step !== run.step || dispatch.round === undefined) return undefined;
  return dispatch.round <= run.round ? guard.restartDispatch(run.wi, session, dispatch.round) : undefined;
}

export function ticketMail({ hubs, runs, cellFor, service, mailbox, waitsFor, moved, workspaceState, protocolOf, log }: {
  hubs: ReadonlyMap<string, Connected>;
  runs(): MailCell | undefined;
  cellFor(profile: string): FormalCell | undefined;
  service(): Sessions;
  mailbox(): ReturnType<typeof createMailbox>;
  waitsFor(session: string): string[];
  moved(hub: string, wi: string): void;
  workspaceState(cwd: string): 'active' | 'disabled' | 'deleted';
  protocolOf(session: Session): string;
  log(line: string): void;
}) {
  const waking = new Set<string>();
  function cells(): ReadonlyMap<string, MailCell> {
    const own = runs();
    return own ? new Map<string, MailCell>([...hubs, [RunsScope.hub, own]]) : hubs;
  }
  function viewOf(id: string) {
    for (const [profile, connection] of cells()) {
      const view = connection.guard.view?.(id);
      if (view) return { profile, connection, view };
    }
  }
  function runOf(connection: MailCell, wi: string) {
    return connection.guard.list().find(run => run.wi === wi);
  }
  const memberFor = (address: LocalAddress) => firstOf(connection => connection.memberMailbox?.resolve?.(address));
  function firstOf<T>(find: (connection: MailCell) => T | undefined): T | undefined {
    for (const connection of cells().values()) {
      const found = find(connection);
      if (found) return found;
    }
  }
  function senderLabel(connection: MailCell, run: Run, from: string): string | undefined {
    const step = Object.entries(connection.guard.members(run.wi).agents).find(([, id]) => from === `session:${id}`)?.[0];
    const butler = service().store.sessions.get(from.slice('session:'.length))?.butler;
    const current = connection.projects.rowFor(run.lane.project, run.wi)?.view().sessionId;
    return step ?? (from === `session:${current}` || (butler?.wi === run.wi && butler.project === run.lane.project) ? 'butler' : undefined);
  }
  function memberMail(connection: MailCell, run: Run, step?: string) {
    const { agents } = connection.guard.members(run.wi);
    return mailbox().pending(step ? [`session:${agents[step]}` as LocalAddress] : undefined).filter(({ message }) =>
      senderLabel(connection, run, String(message.from)) !== undefined && (step !== undefined ||
        memberFor(message.to as LocalAddress)?.wi === run.wi || senderLabel(connection, run, String(message.to)) !== undefined ||
        (String(message.to).startsWith('butler:') && message.workItem === run.wi)));
  }
  const memberSessions = (connection: MailCell, run: Run) => [run.session,
    ...Object.values(connection.guard.members(run.wi).woken).filter(woken => woken.live).map(woken => woken.session)]
    .filter((id): id is string => id !== undefined);
  const startedBy = (id: string, from: string) => service().store.sessions.get(sessionIDOf(from) ?? '')?.startedBy === id;
  const formalTurn = (id: string) => { const found = viewOf(id); return found?.connection.tools.dispatched(id) ? found : undefined; };
  function stepOf(id: string) {
    if (service().store.sessions.get(id)?.dispatch !== 'step') return undefined;
    for (const [hub, { guard }] of cells()) {
      const { wi, step } = guard.placeOfSession(id) ?? {}, run = guard.list().find(row => row.wi === wi);
      if (run && step) return { hub, wi: run.wi, step, run: isRunID(run.wi) ? `${String((run.lane.header as { lane?: string }).lane)} · ${run.wi}` : String(run.lane.slug ?? run.wi) };
    }
  }
  const refusedTurn = () => new PfError('AUTH-403', '还没轮到你，不能派。先用 pf msg send 说。');
  function stayRound(id: string): boolean {
    const found = viewOf(id);
    const run = found && runOf(found.connection, found.view.wi);
    if (!found || run?.status !== 'active') return false;
    const { connection, view } = found;
    if (view.round === 0) {
      return waking.has(`${found.profile}\0${run.wi}\0${view.step}`) ||
        mailbox().pending([`session:${connection.guard.members(run.wi).agents[view.step]}` as LocalAddress]).length > 0;
    }
    if (waitsFor(id).length || mailbox().pending([`session:${id}`]).some(({ message }) => startedBy(id, String(message.from)))) return true;
    const butler = connection.projects.rowFor(run.lane.project, run.wi)?.view().sessionId;
    return connection.tools.undelivered(id) || [...waking].some(key => key.startsWith(`${found.profile}\0${run.wi}\0`)) ||
      [...memberSessions(connection, run), butler].some(other => other && other !== id && (service().hosts.get(other)?.status().running || service().quotaUntil(other))) ||
      memberMail(connection, run).length > 0;
  }
  function runForWi(scope: Project, wi: string | undefined) {
    if (!wi) return;
    const connection = cells().get(scope.hub);
    const run = connection?.guard.list().find(row => row.wi === wi && row.lane.project === scope.project);
    return run ? { connection: connection!, run } : undefined;
  }
  function recheckForSession(id: string) {
    const session = service().store.sessions.get(id);
    if (!session?.butler || session.butler.wi === undefined) return;
    const connection = cells().get(session.butler.cell);
    if (connection) recheckTicket(session.butler.cell, connection, session.butler.wi);
  }
  function startWake(connection: MailCell, profile: string, wi: string, step: string, from: string) {
    const key = `${profile}\0${wi}\0${step}`;
    if (waking.has(key)) return;
    waking.add(key);
    void (async () => {
      try {
        const { state, session } = await connection.tools.wake({ wi, step, from });
        if (state === 'awake' && !service().hosts.has(session!)) await connection.tools.ended(session!, 'exit_other');
        waking.delete(key);
        if (session && connection.guard.view(session)?.round === 0 && !service().hosts.get(session)?.status().running && !stayRound(session)) {
          await connection.tools.ended(session, 'ended_without_result');
        }
      } catch (error) {
        log(`wake ${wi}/${step}: ${errorText(error)}`);
        const run = runOf(connection, wi);
        const fixed = connection.guard.members(wi).agents[step];
        if (run) await mailbox().failPending(`session:${fixed}` as LocalAddress, errorText(error),
          message => senderLabel(connection, run, String(message.from)) !== undefined);
      }
    })().catch(error => log(errorText(error))).finally(() => {
      waking.delete(key);
      recheckTicket(profile, connection, wi);
    });
  }
  function recheckTicket(profile: string, connection: MailCell, wi: string) {
    const run = runOf(connection, wi);
    if (!run || run.status !== 'active' || clearsSteps(run)) return;
    const { agents, woken } = connection.guard.members(wi);
    for (const step of Object.keys(agents)) {
      const session = run.step === step && run.session ? run.session : woken[step]?.live ? woken[step].session : undefined;
      if (session && service().hosts.has(session)) continue;
      const letter = memberMail(connection, run, step)[0];
      if (letter && !(run.step === step && run.session)) {
        startWake(connection, profile, wi, step, senderLabel(connection, run, String(letter.message.from))!);
      }
    }
    for (const id of memberSessions(connection, run)) service().reconsider(id);
  }
  function butlerSessionFor(scope: Project, wi: string) {
    return [...service().store.sessions.values()]
      .filter(row => row.kind === 'butler' && !row.archived && row.butler?.cell === scope.hub &&
        row.butler?.project === scope.project && row.butler?.wi === wi)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
  }
  function ticketIsOpen(scope: Project, wi: string) {
    const ticket = cells().get(scope.hub)?.guard.placeOf(wi);
    return ticket?.project === scope.project && ticket.open;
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
    if (!located || !run || run.status !== 'active' || (woken ? clearsSteps(run) : run.awaiting !== 'session' || run.session !== input.id)) {
      const stale = located && run ? { step: located.view.step, round: located.view.round, session: input.id } : undefined;
      await mailbox().expireDispatch(input.id, 'dispatch-ended', stale);
      return undefined;
    }
    const current: MailDispatch = { step: located.view.step, round: located.view.round, session: input.id };
    const key = dispatchKey(located.profile, run.wi, current.step!, current.round!, current.session!);
    if (input.dispatch !== undefined && input.dispatch !== key) return undefined;
    const brief = woken ? undefined : located.connection.tools?.takeBrief(input.id, key);
    if (brief) return brief;
    const picked = await mailbox().takeForDispatch(input.id, current);
    if (!picked) return undefined;
    const after = viewOf(input.id);
    const afterRun = after ? runOf(after.connection, after.view.wi) : undefined;
    if (!after || !afterRun || afterRun.status !== 'active' || after.view.round !== current.round || after.view.step !== current.step ||
        (woken && (clearsSteps(afterRun) || after.view.session !== input.id))) {
      await mailbox().expireDispatch(input.id, 'dispatch-ended', current);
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
  /** A capsule still to be made must not let a later answer pass an earlier one. */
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
  const rules = {
    saved({ from, to }) {
      const sent = [from, to].flatMap(address => service().store.sessions.get(sessionIDOf(address) ?? '')?.startedBy ?? [])[0], place = sent && stepOf(sent);
      if (place) moved(place.hub, place.wi);
    },
    async inTurn(session, save) {
      const found = formalTurn(session);
      if (!found) throw refusedTurn();
      return found.connection.guard.withStep(found.view.wi, session, () => {
        if (!formalTurn(session)) throw refusedTurn();
        return save();
      });
    },
    members: { fixedStep: session => firstOf(connection => connection.memberMailbox?.fixedStep?.(session)), resolve: memberFor },
    ticketOpen: ticketIsOpen,
    dispatchOf(id) {
      const located = viewOf(id);
      if (located) {
        const run = runOf(located.connection, located.view.wi);
        if (run?.status === 'active') return { step: located.view.step, round: located.view.round, session: id };
      }
      const session = service().store.sessions.get(id);
      if (session?.butler) {
        const current = butlerSessionFor({ hub: session.butler.cell, project: session.butler.project }, session.butler.wi);
        const row = cells().get(session.butler.cell)?.projects.rowFor(session.butler.project, session.butler.wi);
        if (current?.id === id && row?.view().sessionId === id) return { session: id, generation: session.butler.generation };
      }
      return undefined;
    },
    async recordFormal({ scope, message, run, reason }) {
      if (!formalRoot(scope)) throw new PfError('CORE-409', 'Execution cell is not ready.');
      await persistFormal({ scope, message, ...(run ? { run } : {}), ...(reason ? { reason } : {}) });
    },
    formalState({ scope, message }) {
      return formalState(scope, message);
    },
    formalUndelivered({ message, reason }) {
      const scope = message.hub && message.project ? { hub: message.hub, project: message.project } : undefined;
      if (!scope) throw new PfError('CORE-500', 'Cannot persist the owner answer without its project.');
      return persistFormal({ scope, message, reason });
    },
    async admitMail({ address, message, stopped, onBoundary }) {
      const formal = formalOwner(message);
      const failed = (reason: string) => ({ outcome: 'failed' as const, reason });
      const later = (reason: string) => ({ outcome: 'deferred' as const, reason, wait: false });
      const member = memberFor(address);
      if (!member && address.startsWith('session:') && !service().store.sessions.has(address.slice('session:'.length)) && (message.toStep || message.hub === RunsScope.hub ? !runs() : message.hub !== undefined && !hubs.size)) return later('connections-starting');
      let target: LocalAddress | undefined = member?.kind === 'butler' ? member.target : address;
      if (member?.kind === 'step') target = member.session;
      const entry = member && [...cells()].find(([, connection]) => runOf(connection, member.wi));
      const run = member && entry && runOf(entry[1], member.wi);
      if (run?.status === 'done' || run?.status === 'fail') return failed(formal ? 'dispatch-ended' : 'ticket-ended');
      if (member?.kind === 'step' && run && entry && !formal) {
        const [profile, connection] = entry;
        if (run.status !== 'active') return later('ticket-not-active');
        if (clearsSteps(run)) return later('tool-running');
        const id = target?.slice('session:'.length);
        const step = connection.guard.view(sessionIDOf(address) ?? '')?.step ??
          Object.entries(connection.guard.members(run.wi).agents).find(([, fixed]) => address === `session:${fixed}`)![0];
        if (!id || !service().hosts.has(id)) {
          if (id && run.session === id) return later('member-not-awake');
          const from = senderLabel(connection, run, String(message.from));
          if (from) startWake(connection, profile, run.wi, step, from);
          return later(from ? 'member-wake' : 'member-not-awake');
        }
      }
      if (!target?.startsWith('session:')) return later(target ? 'butler-not-ready' : 'member-not-awake');
      const id = target.slice('session:'.length);
      const session = service().store.sessions.get(id);
      if (!session) return failed('session-not-found');
      if (session.kind === 'workflow' && message.source !== 'system') return failed('session-workflow');
      if (session.archived) return failed('session-archived');
      const workspace = session.dispatch === 'step' ? 'active' : workspaceState(session.cwd);
      if (workspace !== 'active') return failed(`workspace-${workspace}`);
      if (session.dispatch === 'step') {
        const found = viewOf(id);
        const active = found && runOf(found.connection, found.view.wi);
        if (!found && !service().hosts.has(id) && (message.hub !== undefined ? !cells().has(message.hub) : hubs.size === 0)) return later('connections-starting');
        if (!found || active?.status !== 'active' || (found.view.round > 0 && active.awaiting !== 'session')) {
          const scope = message.hub !== undefined && message.project !== undefined ? { hub: message.hub, project: message.project } : message.scope;
          const waiting = formal && message.toDispatch && scope ? runForWi(scope, message.workItem ?? message.ref?.wi) : undefined;
          return waiting?.run.status === 'active' && waiting.run.awaiting === 'butler' &&
            restartResume(waiting.connection.guard, waiting.run, message, id)?.ended ? later('dispatch-restart') : failed('dispatch-ended');
        }
        if (!service().hosts.has(id)) return failed('dispatch-ended');
        const { view } = found;
        const boundaryOnly = protocolOf(session) === 'acp';
        if (message.toDispatch && !sameDispatch(message.toDispatch, { step: view.step, round: view.round, session: id })) {
          const chain = restartResume(found.connection.guard, active, message, id);
          if (!chain || chain.ended) return failed('dispatch-ended');
          if (boundaryOnly && onBoundary) {
            const dispatch = dispatchKey(found.profile, active.wi, view.step, view.round, id);
            const opening = service().admit({ id, text: message.text, sendId: message.id, source: 'user', dispatch });
            const result = opening instanceof Promise ? await opening : opening;
            if (result.outcome === 'accepted') {
              onBoundary();
              await result.turn.submitted;
              return { outcome: 'accepted' };
            }
            if (result.outcome === 'refused') return failed(result.reason);
          }
        }
        const host = service().hosts.get(id)!;
        if (boundaryOnly && !host.openingAvailable()) return later('dispatch-boundary');
        const source = message.source === 'user' ? 'user' as const : 'agent' as const;
        const text = stepMailText(message, view.round);
        try {
          const result = !formal && host.status().running
            ? await service().admit({ id, text, sendId: message.id, source, mode: 'steer' })
            : await service().deliver(owner, { id, text, sendId: message.id, source: formal ? 'user' : source });
          if (result === 'queued') return { outcome: 'accepted', queued: true };
          if ('accepted' in result) return result.accepted ? { outcome: 'accepted' } : { outcome: 'deferred', reason: result.reason };
          if (result.outcome === 'accepted') return { outcome: 'accepted', queued: true };
          return { outcome: result.outcome === 'deferred' || mailWait(result.reason) ? 'deferred' : 'failed', reason: result.reason };
        } catch (error) {
          const reason = reasonCode(error), wait = mailWait(reason);
          if (wait === 'stopped') return formal ? failed('dispatch-ended') : later('member-not-awake');
          return wait ? { outcome: 'deferred', reason, wait: wait === 'notice' }
            : failed(error instanceof PfError ? error.detail : errorText(error));
        }
      }
      const connection = session.butler && cells().get(session.butler.cell);
      const quiet = () => {
        const its = connection && runOf(connection, session.butler!.wi);
        return its && (its.held || ownerPaused(connection.guard, its) || connection.answering?.(its.wi));
      };
      if (session.butler) {
        if (!connection) return { outcome: 'deferred', reason: 'connections-starting', wait: false };
        const targetGeneration = message.toGeneration ?? message.toDispatch?.generation ?? message.generation;
        if (targetGeneration !== undefined && targetGeneration !== session.butler.generation) {
          return { outcome: 'failed', reason: 'stale-generation' };
        }
        const row = connection.projects.rowFor(session.butler.project, session.butler.wi);
        if (!row) return { outcome: 'deferred', reason: 'butler-not-ready', wait: false };
        if (row.view().sessionId !== id) return { outcome: 'failed', reason: 'stale-generation' };
        if (quiet()) return later('session-stopped');
        if (!service().hosts.has(id)) {
          try {
            if (await row.attach() !== id) return { outcome: 'failed', reason: 'stale-generation' };
          } catch (error) {
            if (cells().get(session.butler.cell) !== connection) return { outcome: 'deferred', reason: 'connections-starting', wait: false };
            if (mailWait(reasonCode(error)) === 'stopped') return later('session-stopped');
            return { outcome: 'failed', reason: errorText(error) };
          }
        }
      } else if (message.more !== undefined || mailbox().lettersIn(target as LocalAddress).find(({ task }) => task)?.id === message.id) {
        // Should its process not start, the next model takes the first task.
        service().hostFor(session);
      } else if (!service().hosts.has(id)) {
        try { await service().resume(owner, { id }); }
        catch (error) { return { outcome: 'failed', reason: errorText(error) }; }
      }
      if (stopped() || quiet()) return later('session-stopped');
      try {
        const source = message.source === 'user' ? 'user' : 'agent';
        const result = await service().admit({ id, text: deliveryText(message), sendId: message.id, source });
        if (result.outcome === 'accepted') {
          try { await result.turn.submitted; } catch (error) {
            if (mailWait(reasonCode(error)) === 'stopped') return { outcome: 'deferred', reason: 'session-stopped' };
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
        if (mailWait(reasonCode(error))) return { outcome: 'deferred', reason: detail };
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
        const page = service().history(owner, { id: concrete.slice('session:'.length), tail: 1000 });
        return page.rows.some(row => row.kind === 'message' && row.message.role === 'user' &&
          row.message.requestId === message.id && (!formalOwner(message) || row.message.text === message.text));
      } catch { return false; }
    },
    validateReply({ original, target }) {
      const { hub, project } = original;
      const wi = service().store.sessions.get(sessionIDOf(target) ?? '')?.butler?.wi;
      const run = hub !== undefined && project !== undefined ? runForWi({ hub, project }, wi)?.run : undefined;
      if (run?.status === 'done' || run?.status === 'fail') throw new PfError('CORE-409', hub === RunsScope.hub ? '这次运行已经结束' : '票已结束');
      if (memberFor(target)) return;
      if (!target.startsWith('session:')) return;
      const id = target.slice('session:'.length);
      const session = service().store.sessions.get(id);
      if (!session && !viewOf(id)) throw new PfError('CORE-404', 'Reply target instance not found.');
      if (session?.kind === 'workflow') throw new PfError('CORE-404', 'Reply target instance not found.');
    },
  } satisfies Partial<MailboxPorts>;
  return { cells, stepOf, viewOf, runOf, runForWi, stayRound, formalTurn, refusedTurn, recheckTicket, recheckForSession, takeNextForDispatch, persistFormal, rules };
}
