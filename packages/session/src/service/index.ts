import type { Agent, AgentsReply, LastReply, LibraryEditingState, SkillsReply } from '@polyforge/contract';
import { failure, PfError } from '@polyforge/kernel';
import { allowAll, presets, sameAccess, type PresetId } from '../access/index.ts';
import { createDraftChats } from '../draft-chat.ts';
import { eventSendRefusal } from '../refusals.ts';
import { createHarnessRegistry } from '../harness/registry.ts';
import { attachDraftEditing, libraryEditing, type LibraryEditKind } from '../library-editing.ts';
import { recordPage } from '../model/index.ts';
import { SessionStore, type Harness, type Session } from '../store.ts';
import { onAccountInUse, runTask, taskArgs, taskEnvironment } from '../task/dispatch.ts';
import { createPages } from './pages.ts';
import { createSharing } from './sharing.ts';
import { createTurns, refusal, requireWorkflowHostSession, type Principal, type Ref, type SessionOptions, type Task } from './turns.ts';
import { createWorkflowSessions } from './workflow-sessions.ts';

function wrapAgents(
  agents: ReturnType<typeof createPages>['agents'],
  editing: () => ReadonlyMap<string, LibraryEditingState>,
  onChange?: () => void,
) {
  const attach = <T extends AgentsReply>(reply: T): T => ({
    ...reply,
    drafts: attachDraftEditing(reply.drafts, editing()),
  });
  return {
    ...agents,
    read: () => attach(agents.read()),
    async change(principal: Principal, input: Record<string, unknown>) {
      const reply = await agents.change(principal, input);
      onChange?.();
      return attach(reply);
    },
    place(input: Record<string, unknown>) {
      const placed = agents.place(input);
      onChange?.();
      return placed;
    },
  };
}

function wrapSkills(
  skills: ReturnType<typeof createPages>['skills'],
  editing: () => ReadonlyMap<string, LibraryEditingState>,
  onChange?: () => void,
) {
  const attach = (reply: SkillsReply): SkillsReply => ({
    ...reply,
    drafts: attachDraftEditing(reply.drafts, editing()),
  });
  return {
    ...skills,
    read: () => attach(skills.read()),
    async change(principal: Principal, input: Record<string, unknown>) {
      const reply = await skills.change(principal, input);
      onChange?.();
      return attach(reply);
    },
  };
}

export function sessions(options: SessionOptions & { onLibraryChange?: (kind: 'agent' | 'skill') => void }) {
  const store = new SessionStore(options.state);
  const harnessRegistry = createHarnessRegistry(options.adapters, options.stepAdapters, options.facts);
  const sharing = createSharing(options, store);
  const turns = createTurns(
    options,
    store,
    harnessRegistry,
    sharing.lastButler,
    id => pages.forgetSeen(id),
    session => pages.agentsFor(session),
    {
      quiet: (id, well) => pages.handovers.quiet(id, well),
      idle: id => pages.handovers.idle(id),
      ended: (...args) => pages.chain.ended(...args),
      changing: id => pages.changing(id) !== undefined,
      onDuty: id => pages.isOnDuty(id),
      listenerWordOf: sendId => pages.listenerWordOf(sendId),
    },
  );
  const pages = createPages(options, store, turns, sharing, harnessAvailable);
  const workflows = createWorkflowSessions(options, store, turns, harnessAvailable, pages);
  // Last: whoever listens is not built yet while this starts, and what a start changes is told to nobody.
  store.onChange = () => options.onChange?.();
  pages.startTimers();
  pages.startListeners();
  const { session, active } = turns;

  async function harnessAvailable(harness: Harness): Promise<boolean> {
    if (options.available) return options.available(harness);
    const adapter = options.adapters[harness];
    if (!adapter) return false;
    try { return await adapter.available(); }
    catch { return false; }
  }

  function lastReply(id: string): LastReply | undefined {
    const running = turns.hosts.get(id)?.runningPicks;
    const model = running?.model && store.hasReply(id) ? running.model : store.replyModel(id);
    const effort = running?.effort ?? session(id).requested?.effort;
    return model && { model, ...(effort && { effort }) };
  }

  function history(_principal: Principal, { id, tail = 100, before }: Ref & { tail?: number; before?: string }) {
    requireWorkflowHostSession(_principal, session(id));
    try { return recordPage(store.history(id, tail, before)); }
    catch (error) { return refusal(error); }
  }
  async function run(_principal: Principal, input: Task, signal = new AbortController().signal) {
    const { harness, cwd, requested, text, maxTokens = 0 } = input;
    signal.throwIfAborted();
    const resolved = harnessRegistry.resolve(harness, 'task');
    if (!resolved.ok) throw new PfError('', resolved.refusal);
    const launch = await resolved.adapter.taskLaunch?.();
    if (!launch?.binary) throw new PfError('', 'Task harness unavailable.');
    const model = requested?.model;
    const candidate = { harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id ?? '', effort: requested?.effort ?? '' };
    const env = taskEnvironment(candidate, process.env, input.env, input.secrets, launch.variables);
    signal.throwIfAborted();
    const { result, err, rows } = await runTask(signal, {
      candidate, prompt: text, maxTokens, taskID: env.PF_TASK_ID ?? '', limits: {},
    }, await onAccountInUse(harness, options.state, { bin: launch.binary, args: taskArgs(candidate), cwd, env }));
    signal.throwIfAborted();
    if (err) return refusal(err);
    return { text: result.report, tokens: result.tokens, tokenCapped: result.tokenCapped, rows: rows ?? [] };
  }

  const libraryEditingState = (kind: LibraryEditKind) => libraryEditing(store, turns.hostOf, pages.running, kind);
  const agents = wrapAgents(pages.agents, () => libraryEditingState('agent'), () => options.onLibraryChange?.('agent'));
  const skills = wrapSkills(pages.skills, () => libraryEditingState('skill'), () => options.onLibraryChange?.('skill'));

  return {
    pageHistory(id: string, tail: number) {
      const reply = lastReply(id);
      return { context: store.history(id, tail), turns: store.turns(id), ...(reply && { lastReply: reply }) };
    },
    start: turns.start, stop: turns.stop, resume: turns.resume, history, turn: turns.turn, writeNote: turns.writeNote,
    admit: turns.admit, onAvailable: turns.onAvailable, state: options.state, store, hosts: turns.hosts, hostFor: turns.hostFor,
    deadlineCause: turns.deadlineCause, progress: turns.progress, quotaUntil: turns.quotaUntil, heldMs: turns.heldMs,
    retryQuota: turns.retryQuota, endQuotaWait: turns.endQuotaWait, deliver: turns.deliver,
    busy: turns.sessionBusy, childAtWork: (id: string) => pages.childAtWork(session(id)) !== undefined, switching: turns.switching, settled: turns.settled, exited: turns.exited, takesOver: pages.chain.takesOver, close: turns.close, reconsider: turns.reconsider, promote: turns.promote,
    stepCommand: turns.stepCommand,
    tasks: { run: (...args: Parameters<typeof run>) => run(...args).catch(refusal) },
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values())
      .filter(item => item.kind !== 'workflow' || _principal.kind === 'user').map(item => ({ ...item })),
    agents, agentsToName: pages.agentsToName, skills, busyHolds: pages.busyHolds,
    libraryEditing: libraryEditingState,
    draftChats(spec: { home: (id: string) => string; dir: (id: unknown) => string; authoring: Agent }) {
      return createDraftChats<Principal>({
        store,
        start: pages.agentStart,
        archive: (principal, id) => pages.patch(principal, { id, archived: true }),
        async restore(principal, id) {
          await pages.patch(principal, { id, archived: false });
          await turns.hostFor(store.sessions.get(id)!).resume();
        },
        erase: (principal, id) => pages.erase(principal, { id, removeWorktrees: false }),
        ...spec,
      });
    },
    stopInside: pages.stopInside, rows: pages.rows, liaison: pages.liaison, reader: pages.reader, ensure: pages.ensure,
    templates: pages.templates, startFrom: pages.startFrom, projectFor: pages.projectFor,
    refuseWorkflowStart: pages.refuseWorkflowStart,
    refuseEventSend(id: string): void {
      const why = eventSendRefusal(session(id));
      if (why) throw failure(403, why);
    },
    startedNamed: pages.startedNamed, stopStarted: pages.stopStarted, waited: pages.waited,
    removeUnused: pages.removeUnused, tooLong: (id: string) => pages.handovers.due(session(id)),
    stopTimers() {
      pages.stopTimers();
      pages.stopListeners();
    },
    checkTimers: pages.checkTimers,
    stopListeners: pages.stopListeners,
    drainListeners: pages.drainListeners,
    retryEventDelivery: pages.retryEventDelivery,
    cleanupTryouts: pages.cleanupTryouts,
    closeTryouts: pages.closeTryouts,
    running: pages.running,
    hasAccess: (id: string, access: PresetId = 'allow-all') => sameAccess(session(id).access ?? allowAll, presets[access]),
    patch: pages.patch, erase: pages.erase, background: pages.background, worktrees: pages.worktrees, command: pages.command,
    ...workflows, publicSessions: sharing.publicSessions, butlerPublic: sharing.butlerPublic,
    contextUsage: (_principal: Principal, { id }: Ref) => {
      const item = session(id);
      requireWorkflowHostSession(_principal, item);
      return item.contextUsage;
    },
    subscribe: (_principal: Principal, { id }: Ref, listener: (event: Record<string, unknown>) => void) => {
      const item = session(id);
      requireWorkflowHostSession(_principal, item);
      return active(id).subscribe(listener);
    },
    probe: (_principal: Principal, { harness }: { harness: Harness }) =>
    options.adapters[harness]?.available().catch(refusal) ?? Promise.reject(new PfError('', `Harness adapter is unavailable: ${harness}`)),
  };
}
export type Sessions = ReturnType<typeof sessions>;
