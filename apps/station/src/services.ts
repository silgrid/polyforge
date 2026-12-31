import type { butlerPf } from '@polyforge/execution';
import { createBus, topics } from '@polyforge/events';
import { Slots, answerQuestion, returnedToDraft, ticketMail, type Connected, type FormalCell, type MailCell } from '@polyforge/execution';
import { butlerAddress, createDirectory, createMailbox, type Message, type Project } from '@polyforge/messaging';
import { createAgentIndex, createDrafts, createHandBack, createLiaison, createOverviews, createPostOffice, createProgress, type Liaison, type SessionNow } from '@polyforge/messaging/host';
import { buildSessionChains, editsDraft, liaisonAgent, sessionProject, sessions, useRefusal, type Harness, type Session, type SessionOptions, type Sessions, type TurnLimits } from '@polyforge/session/host';
import type { HarnessUse } from '@polyforge/contract';
import { defaultMaxConcurrentJobs } from '@polyforge/settings';
import { errorText, failure, PfError } from '@polyforge/kernel';
import type { workflowRuns } from '@polyforge/workflow/host';
import { bindEventSources } from './events.ts';

export type RunsCell = MailCell & Omit<ReturnType<typeof workflowRuns>, keyof MailCell>;

export const owner = { kind: 'user' } as const;
const goOnText = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';

export function stationServices(options: SessionOptions, bus = createBus(), log: (line: string) => void = console.error, jobs = defaultMaxConcurrentJobs()) {
  const formalCells = new Map<string, FormalCell>();
  const hubs = new Map<string, Connected>();
  let runs: RunsCell | undefined;
  const cellFor = (profile: string): FormalCell | undefined => formalCells.get(profile) ?? hubs.get(profile);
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
    for (const [hub, connection] of cells()) {
      const project = connection.projectOf(id);
      if (project) return { hub, project };
    }
  }
  function startedRuns(): RunsCell {
    if (!runs) throw new PfError('CORE-409', '主机还在启动，稍等再试。');
    return runs;
  }
  const workspaceState = (cwd: string): 'active' | 'disabled' | 'deleted' => {
    if (options.workspaces?.deletedAt(cwd)) return 'deleted';
    if (options.workspaces?.disabledAt(cwd)) return 'disabled';
    return 'active';
  };
  function autoName({ firstMessage, agent }: Session, limit: number): string {
    const words = (firstMessage ?? agent?.name ?? '').replace(/\s+/gu, ' ').trim();
    return Array.from(words).slice(0, limit).join('');
  }
  function calledBy(session: Session): { name?: string; auto?: string } {
    const { title, agent } = session;
    if (agent?.id === liaisonAgent) return { name: agent.name };
    const auto = autoName(session, 40);
    return { ...(title && { name: title }), ...(auto && { auto }) };
  }
  function sessionNamed(id: string): { name?: string; gone?: true; startedBy?: string; public?: boolean } | undefined {
    const session = service.store.sessions.get(id);
    if (!session) return undefined;
    const { name, auto } = calledBy(session), called = name ?? auto;
    return { ...(called && { name: called }), ...(session.archived && { gone: true }),
      ...(session.startedBy && { startedBy: session.startedBy }), public: service.publicSessions()(session) };
  }
  const { cells, stepOf, viewOf, runOf, runForWi, stayRound, recheckTicket, recheckForSession, takeNextForDispatch, persistFormal, formalTurn, refusedTurn, rules } = ticketMail({
    hubs, runs: () => runs, cellFor, service: () => service, mailbox: () => mailbox, waitsFor, workspaceState, protocolOf, log,
    moved: (hub, wi) => bus.publish(topics.run(hub, wi), 'member.changed', { wi }) });
  const service: Sessions = sessions({ ...options, limits: sessionLimits,
    lettersWait: id => mailbox.awaits(`session:${id}`),
    wordOf: (id, letter) => mailbox.wordOf(id, letter),
    onChange() { options.onChange?.(); office.sessionsChanged(); },
    onEnding: ({ id }, act, why) => handBack.ends(id, act, why),
    stepOf,
    async spoken({ id, butler }, said) {
      const cell = cells().get(butler!.cell);
      if (!cell) throw failure(409, '主机还在启动，稍等再发。', { accepted: false });
      return cell.speak(butler!.wi, id, said);
    },
    onPrompt(id) { void mailbox.goOn(id).catch(error => log(errorText(error))); },
    onHandover: from => mailbox.flush(`session:${from}`).catch(error => log(errorText(error))),
    onTakeOver: (from, to, more) => handBack.passOn(from, to, more),
    onNoModelLeft: (id, why) => handBack.noModelLeft(id, why),
    onBackground(session, task) {
      options.onBackground?.(session, task);
      if (task.status !== 'running' && task.kind !== 'cron') handBack.backgroundEnded(session.id);
    }, stayRound: options.stayRound ?? stayRound,
    takeNextForDispatch: options.takeNextForDispatch ?? takeNextForDispatch,
    publish(topic, kind, data) {
      const id = topic.slice('session/'.length);
      if (kind === 'session.row') {
        mailbox.sessionRow(id, data);
        progress.row(id, data);
        handBack.row(id, data);
        void overviews.row(id, data);
        if (data.type === 'agent_settled' || data.type === 'prompt_done') queueMicrotask(() => recheckForSession(id));
        return;
      }
      bus.publish(topic, kind, data);
      const { butler } = service.store.sessions.get(id) ?? {};
      if (butler) {
        bus.publish(topics.run(butler.cell, butler.wi), kind, { ...data, wi: butler.wi });
        return;
      }
      const located = viewOf(id);
      for (const [profile, connection] of cells()) {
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
  function sessionNow(id: string): SessionNow | undefined {
    const { store, hosts } = service, known = store.sessions.get(id), starter = store.sessions.get(known?.startedBy ?? '');
    const host = hosts.get(id), status = host?.status();
    return known && { away: starter?.archived === true || known.handedTo !== undefined || (starter?.dispatch === 'step' && !stepOf(starter.id)), running: status?.running === true || service.switching(id), awaiting: status?.awaitingInput === true,
      background: (host?.backgroundTasks() ?? []).flatMap(({ kind, taskId }) => kind === 'cron' ? [] : [taskId]),
      closed: host?.closed === true, gone: host?.gone !== false, stopped: host?.stopped === true,
      opener: host?.opener, answers: since => store.answersSince(id, since) };
  }
  const handBack = createHandBack({ log, mailbox: () => mailbox, session: sessionNow, letters: () => progress, takesOver: service.takesOver });
  function protocolOf(session: { harness: Harness }): string {
    return (options.stepAdapters?.[session.harness] ?? options.adapters[session.harness])?.protocol ?? session.harness;
  }
  function waitsFor(id: string): string[] { return service.waited(id, handBack.open); }
  const stopStarted = (id: string, whenItCan?: true) => service.stopStarted(id, stopAgent, whenItCan && handBack.open);
  const mailbox: ReturnType<typeof createMailbox> = createMailbox({ ...rules,
    taskFailed: ({ address, message, reason }) => handBack.undelivered(address.slice('session:'.length), message, reason), state: options.state, bus, projectOf,
    inProject: (id, { hub, project }) => projectsOf(id).some(own => own.hub === hub && own.project === project),
    agent: sessionNamed, turnWord: id => service.store.sessions.get(id)?.turnWord, heir: id => service.store.heir(id),
    available: input => service.onAvailable(input.id, input.source, input.retry, false, input.steer === true),
    ticketClaimed: (scope, wi) => hubs.get(scope.hub)?.claims.sessionID(wi) !== undefined,
    ticketSlug(scope, wi) {
      const slug = runForWi(scope, wi)?.run.lane.slug;
      return typeof slug === 'string' ? slug : undefined;
    },
    butlerTicket: id => service.store.sessions.get(id)?.butler?.wi,
    resolveButler(scope, wi) {
      const session = cells().get(scope.hub)?.projects.rowFor(scope.project, wi)?.view().sessionId;
      return session ? `session:${session}` : undefined;
    },
    formalRoute({ run }) {
      const session = run.session ? service.store.sessions.get(run.session) : undefined;
      return run.status === 'active' && session?.dispatch === 'step' ? 'direct' : 'execution';
    },
    notifyFailure({ message }) {
      const connection = message.hub ? cells().get(message.hub) : undefined;
      const wi = message.workItem ?? message.ref?.wi;
      if (connection && wi) recheckTicket(message.hub!, connection, wi);
    } });
  const projectsAt = (profile: string, cwd: string) => hubs.get(profile)?.projectsAt?.(cwd) ?? [];
  const roots = () => options.workspaces?.roots?.() ?? [];
  function workspaceProjects(): (dir: string) => readonly string[] {
    if (!options.workspaces?.pairs) {
      return dir => [...hubs.keys()].flatMap(hubName => projectsAt(hubName, dir).map(project => `${hubName}/${project}`));
    }
    const byRoot = new Map<string, string[]>();
    for (const { workspace, profile, project } of options.workspaces.pairs()) {
      const list = byRoot.get(workspace) ?? [];
      list.push(`${profile}/${project}`);
      byRoot.set(workspace, list);
    }
    return dir => byRoot.get(options.workspaces!.of(dir) ?? dir) ?? [];
  }
  function projectsFor(profile: string, session: Session): string[] {
    if (session.kind || session.dispatch || service.store.blank(session)) return [];
    if (session.agent?.id === liaisonAgent) return liaison.registers(profile, session.id) ? roots().flatMap(root => projectsAt(profile, root)) : [];
    return service.store.sessions.get(service.store.heir(session.id))!.archived || workspaceState(session.cwd) !== 'active' ? [] : projectsAt(profile, session.cwd);
  }
  function projectsOf(id: string): Project[] {
    const session = service.store.sessions.get(id);
    return session ? [...hubs.keys()].flatMap(hub => projectsFor(hub, session).map(project => ({ hub, project }))) : [];
  }
  const progress = createProgress({ state: options.state, mailbox: () => mailbox, office: () => office, session: sessionNow,
    isPublic: id => service.publicSessions()(service.store.sessions.get(id)!),
    registered: (profile, id) => projectsFor(profile, service.store.sessions.get(id)!).length > 0, passesOn: id => liaison.speaks(id) });
  const office = createPostOffice({ state: options.state, mailbox, log,
    agents(profile) {
      const connection = hubs.get(profile);
      if (!connection?.projectsAt) return undefined;
      const isPublic = service.publicSessions();
      const { agentChains } = buildSessionChains(service.store, { turns: [], bySession: new Map(), links: [] });
      const agentHeads = new Set(agentChains.map(chain => chain.headId));
      const projectsByDir = workspaceProjects();
      return [...service.store.sessions.values()].flatMap(session => {
        const projects = projectsFor(profile, session);
        if (!projects.length) return [];
        const { name, auto } = calledBy(session), model = session.requested?.model, called = session.handedTo ? `${name ?? auto}（已交接）` : name;
        let startMeta: { started_at: string; starter: string; agent?: string; project?: string } | undefined;
        if (agentHeads.has(session.id)) {
          const resolved = sessionProject(session, { workspaceProjects: projectsByDir });
          if (!resolved || resolved.startsWith(`${profile}/`)) {
            const starter = session.timer
              ? 'timer'
              : session.startedBy
                ? `agent:${service.store.heir(session.startedBy)}`
                : 'user';
            const agent = session.agent?.name;
            startMeta = {
              started_at: new Date(session.createdAt).toISOString(),
              starter,
              ...(agent && { agent }),
              ...(resolved && { project: resolved.slice(profile.length + 1) }),
            };
          }
        }
        return [{ id: session.id, projects, ...(called && { name: called }), ...(auto && { auto_name: auto }), ...(isPublic(session) && { public: true }),
          harness: session.harness, ...(model && { model: model.provider ? `${model.provider}/${model.id}` : model.id }),
          last_active_at: new Date(service.store.lastMessageAt(session)).toISOString(), ...startMeta }];
      });
    },
    handed: (...asked) => liaison.handed(...asked),
    butler(profile, wi) {
      const connection = hubs.get(profile), run = connection && runOf(connection, wi);
      if (!connection) return undefined;
      if (connection.claims?.sessionID(wi) === undefined) return run?.status === 'done' ? 'ended' : undefined;
      if (!run || returnedToDraft(run)) {
        const project = connection.claims.projectOf?.(wi);
        return project === undefined ? undefined : butlerAddress({ hub: profile, project });
      }
      const { butler } = connection.guard.members(wi);
      return run.status === 'done' || run.status === 'fail' ? 'ended' : butler ? `session:${butler}` : undefined;
    } });
  for (const { id, startedBy, inFlight } of service.store.sessions.values()) if (startedBy && inFlight) handBack.cut(id);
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
            continue;
          }
          const admitted = ready && service.admit({ id, ...ready, sendId, source: 'user' });
          const result = admitted instanceof Promise ? await admitted : admitted;
          if (result?.outcome === 'refused') throw new PfError('', result.detail ?? result.reason);
          if (result?.outcome === 'accepted') {
            ready = undefined;
            answering = true;
            try {
              await result.turn.submitted;
              entered();
              return await result.turn.done;
            } finally { answering = false; }
          }
          await new Promise<void>(resolve => {
            const off = service.onAvailable(id, 'user', () => { off(); resolve(); });
          });
        }
      }
      return { ended: run(), async stop() { if (answering) await service.hosts.get(id)?.abort(); } };
    },
    changed: ({ id, state }) => { bus.publish(topics.drafts, 'draft.changed', { id, state }); } });
  function ticketSlug(profile: string, wi: string): string | undefined {
    const slug = hubs.get(profile)?.guard.list().find(run => run.wi === wi)?.lane.slug;
    return typeof slug === 'string' ? slug : undefined;
  }
  const rounds = createAgentIndex({ mailbox, office, drafts, progress, session: sessionNamed,
    ticket: wi => [...hubs.keys()].map(profile => ticketSlug(profile, wi)).find(slug => slug !== undefined) });
  function liaisonSession() {
    const known = service.liaison(), now = known && sessionNow(known.id);
    return now && { id: known.id, ...now };
  }
  const bound = async () => await options.workspaces?.bound?.() ?? [];
  const openLiaison = async () => (await service.ensure(owner, { agent: liaisonAgent })).sessionId;
  const overviews = createOverviews({ state: options.state, mailbox, bound, session: liaisonSession, open: openLiaison, log });
  const liaison: Liaison = createLiaison({ state: options.state, mailbox, office, rounds, overviews, bound, session: liaisonSession, open: openLiaison, log,
    name: id => sessionNamed(id)?.name,
    reader(id) {
      const session = service.reader(id);
      return session && [...hubs.keys()].flatMap(hub => projectsAt(hub, session.cwd).map(project => ({ hub, project })));
    } });
  const directory = createDirectory(() => {
    const places = new Map<string, { workspace?: string; state: ReturnType<typeof workspaceState> }>();
    const sessionRows = [...service.store.sessions.values()].filter(session => !service.store.blank(session) && !editsDraft(session)).map(session => {
      let place = places.get(session.cwd);
      if (!place) places.set(session.cwd, place = { workspace: options.workspaces?.of(session.cwd), state: workspaceState(session.cwd) });
      const { workspace, state } = place;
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
  });
  const sources = bindEventSources(bus, { guard: profile => (cells().get(profile) ?? hub(profile)).guard, slots, sessions: service, principal: owner });
  async function reconcile() {
    await Promise.all([...hubs.values()].map(connection => connection.reconcile().catch(error => log(errorText(error)))));
    await mailbox.recover().catch(error => log(errorText(error)));
  }
  /** What a stop left unanswered, except by a session archived since. */
  async function catchUp() {
    await reconcile();
    handBackAll();
  }
  function handBackAll() { for (const { id, archived } of service.store.sessions.values()) if (!archived) handBack.attempt(id); }
  /** Called before the engine stops. A held letter is stored and not delivered; the next start delivers it. */
  function leaveGoOn() {
    for (const [id, host] of service.hosts) {
      const { dispatch, butler } = service.store.sessions.get(id)!;
      const undelivered = mailbox.pending([`session:${id}`]).some(({ message }) => message.id.startsWith('go-on:'));
      if ((!host.cutShort && !undelivered) || dispatch || (butler && runForWi({ hub: butler.cell, project: butler.project }, butler.wi)?.run.status === 'active')) continue;
      void mailbox.hold(id);
      mailbox.accept({ id: `go-on:${crypto.randomUUID()}`, from: 'user:owner@localhost', to: `session:${id}`, text: goOnText,
        at: new Date().toISOString(), source: 'system' });
    }
  }
  async function stopAgent(given: string) {
    const id = await service.settled(given);
    return handBack.stop(id, async () => service.hosts.get(id)?.stopFor('停下'));
  }
  return { catchUp, handBackAll, leaveGoOn, stopAgent, stopStarted, waitsFor, formalTurn, refusedTurn, recheckTicket(profile: string, wi: string) { const connection = cells().get(profile); if (connection) recheckTicket(profile, connection, wi); },
    bus, sessions: service, slots, mailbox, directory, office, progress, rounds, liaison, drafts, sessionNamed, ticketSlug, projectsOf, stepOf, workspaceProjects, hub, hubs, cells, runs: startedRuns, useRuns(cell: RunsCell | undefined) { runs = cell; }, sources, reconcile, log,
    bindExecutionCell(profile: string, cell: FormalCell) { formalCells.set(profile, cell); },
    unbindExecutionCell(profile: string) { formalCells.delete(profile); },
    answerQuestion(profile: string, id: string, text: string): Promise<unknown> { return answerQuestion(this, profile, id, text); },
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
    disabled: (_cwd: string) => false, workspaceState, workspaceOf: (cwd: string) => options.workspaces?.of(cwd), threshold: () => 600_000,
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
