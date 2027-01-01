import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handoverText, LANE_AGENT_FILE, sameModel, type AgentSettings, type CandidateHarness, type ContextUsage, type HarnessPicks as Picks, type LaneAgent } from '@polyforge/contract';
import { topics, type Bus } from '@polyforge/events';
import { errorText, failure } from '@polyforge/kernel';
import { parseAgent } from '../model/agent.ts';
import { splitLane } from '../model/header.ts';
import { runOpen, standsStill } from '../model/run.ts';
import { runButler, type ButlerOptions, type ButlerParts } from './butler.ts';
import type { Guard } from './guard.ts';

const owner = { kind: 'user' } as const;
type Principal = typeof owner;
type Key = { cell: string; project: string; wi: string; generation: number; book?: string };
type Session = { id: string; cwd: string; harness: CandidateHarness; kind?: string; butler?: Key; requested?: Picks; archived?: boolean; firstMessage?: string };
type Lifecycle = {
  prepare(): Promise<{ handbooks?: string; handover?: string } | undefined>;
  consumed(): boolean;
  ended(round: { id: string; error?: string; usage?: Promise<void> }): Promise<void> | void;
};
type Open = { profile: { kind: 'interactive'; env: Record<string, string> }; lifecycle: Lifecycle };
type Pass = { env: Record<string, string>; bind(session: string): void; revoke(): void };
export type SessionOptions = Pick<ButlerOptions, 'hub' | 'project' | 'wi' | 'park' | 'onError'> & {
  cwd: string; bus: Bus; guard: Guard; ending: Set<Promise<unknown>>;
  sessions: {
    store: { sessions: Map<string, Session>; update(session: Session, patch: { archived?: boolean; butler?: Key }): unknown };
    hosts: Map<string, { watchExit(left: () => void): () => void; status(): { running: boolean }; held?: unknown; backgroundRunning?: unknown }>;
    start(p: Principal, input: Open & { harness: CandidateHarness; requested?: Picks; access?: LaneAgent['access']; cwd: string; butler: Key }, signal?: AbortSignal): Promise<Session>;
    resume(p: Principal, input: Omit<Open, 'lifecycle'> & { id: string; lifecycle?: Lifecycle }, signal?: AbortSignal): Promise<Session>;
    turn(p: Principal, input: { id: string; text: string; source: 'workflow-system' }, signal?: AbortSignal): Promise<unknown>;
    stop(p: Principal, input: { id: string }): unknown;
    contextUsage(p: Principal, input: { id: string }): ContextUsage | undefined;
    tooLong(id: string): boolean;
    hasAccess(id: string, access: LaneAgent['access']): boolean;
    writeNote(id: string, signal?: AbortSignal): Promise<string>;
  };
  mailbox: {
    resume(id: string): Promise<unknown>;
    migrateSession(scope: { hub: string; project: string }, from: string, runId: string): Promise<unknown>;
    migrate(scope: { hub: string; project: string }, to: { session: string; generation: number }, runId: string): Promise<unknown>;
  };
};
export type SessionParts = ButlerParts & {
  select(models: string[] | undefined): Promise<{ harness: CandidateHarness; requested: Picks | undefined } | undefined>;
  agent(): Promise<AgentSettings | undefined>;
  books(): Promise<{ handbooks: string; unread?: boolean }>;
  brief?(): string;
  addressBook(): string;
  pass(runId: string, generation: number): Pass;
  threshold(): number;
};

export function butlerSession({ hub, project, wi: runId, cwd, bus, guard, sessions, mailbox, park, onError, ending }: SessionOptions, parts: SessionParts,
  onRemoved: () => void) {
  const scope = { hub, project };
  const pair = { profile: hub, project, workspace: cwd };
  const matches = (session: { kind?: string; butler?: { cell: string; project: string; wi: string } }) =>
    session.kind === 'butler' && session.butler?.cell === hub && session.butler?.project === project &&
    session.butler?.wi === runId;
  const allMatching = () => [...sessions.store.sessions.values()].filter(matches);
  const maxGeneration = () => allMatching().reduce((max, session) => Math.max(max, session.butler!.generation), 0);
  const activeSaved = () => allMatching().filter(session => !session.archived)
    .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
  const saved = activeSaved();
  let generation = saved ? saved.butler!.generation : maxGeneration() + 1;
  let id = saved?.cwd === cwd ? saved.id : undefined;
  let pass: Pass | undefined;
  let state = 'starting', reason: string | undefined;
  let opening: Promise<string> | undefined, coming: Promise<unknown> | undefined, retry: NodeJS.Timeout | undefined;
  let unwatch: (() => void) | undefined, failures = 0;
  let switching: Promise<void> | undefined;
  let pendingRemoval = false, removed = false;
  const abort = new AbortController();
  function become(next: string, why?: string) {
    state = next;
    reason = why;
    bus.publish(topics.butler(hub, project), 'butler.state', { wi: runId, state, ...(reason && { reason }) });
  }
  const laneFile = (name: string) => readFileSync(join(parts.dir(runId), 'lane', name), 'utf8');
  const laneAgent = () => parseAgent(existsSync(join(parts.dir(runId), 'lane', LANE_AGENT_FILE)) ? laneFile(LANE_AGENT_FILE) : undefined);
  let settings: AgentSettings | undefined, chosen: { models?: string[] } | undefined;
  async function reread() {
    try { settings = await parts.agent(); } catch (error) { onError(error); }
    return settings;
  }
  async function books() {
    const { handbooks, unread } = await parts.books();
    const text = [handbooks, laneAgent().prompt, (await reread())?.note].filter(Boolean).join('\n\n');
    return { handbooks: text, book: unread ? undefined : createHash('sha256').update(text).digest('hex') };
  }
  const currentRun = () => guard.list().find(run => run.wi === runId && run.lane.project === project);
  function detach() {
    unwatch?.();
    unwatch = undefined;
    const stopped = id ? sessions.stop(owner, { id }) : undefined;
    pass?.revoke();
    pass = undefined;
    return stopped;
  }
  function failed(error: unknown) {
    if (abort.signal.aborted || retry || state === 'stopped') return;
    detach();
    const why = errorText(error);
    if (++failures >= 5) { become('stopped', `连续 ${failures} 次没能拉起：${why}`); return; }
    become('restarting', why);
    retry = setTimeout(() => { retry = undefined; void attach().catch(onError); }, 5000 * 2 ** (failures - 1));
    retry.unref?.();
  }
  const letters = () => { if (id) void mailbox.resume(id).catch(onError); };
  const stood = () => failure(409, '已暂停，继续后才会执行', { reason: 'session-stopped' });
  async function attach() {
    if (removed) throw new Error(parts.words.removed);
    if (standsStill(currentRun())) throw stood();
    if (retry || state === 'stopped') throw new Error(reason);
    if (opening) return opening;
    if (id && pass && sessions.hosts.has(id)) return id;
    opening = open().catch(error => {
      if (state !== 'no-model' && !standsStill(currentRun())) failed(error);
      throw error;
    }).finally(() => { opening = undefined; });
    return opening;
  }
  async function open() {
    await detach();
    abort.signal.throwIfAborted();
    const { models, access } = laneAgent();
    chosen ??= { models: (await reread())?.models ?? models };
    const pick = await parts.select(chosen.models);
    abort.signal.throwIfAborted();
    if (!pick) {
      become('no-model', parts.words.noModel);
      throw new Error(reason);
    }
    if (state === 'no-model') become('starting');
    const previous = id ? sessions.store.sessions.get(id) : undefined;
    const resuming = Boolean(previous && previous.harness === pick.harness &&
      sameModel(previous.requested?.model, pick.requested?.model) && previous.requested?.effort === pick.requested?.effort &&
      sessions.hasAccess(previous.id, access));
    if (!resuming) id = undefined;
    const expectedGeneration = resuming ? previous!.butler!.generation : maxGeneration() + 1;
    pass = parts.pass(runId, expectedGeneration);
    const profile = { kind: 'interactive' as const, env: pass.env };
    const butlerKey = { cell: hub, project, wi: runId, generation: expectedGeneration };
    const started = resuming ? sessions.resume(owner, { id: previous!.id, profile, lifecycle: lifecycle() }, abort.signal) :
      sessions.start(owner, { ...pick, access, cwd, profile, lifecycle: lifecycle(), butler: butlerKey }, abort.signal);
    coming = started;
    const session = await started;
    id = session.id;
    generation = session.butler!.generation;
    if (standsStill(currentRun())) {
      await detach();
      throw stood();
    }
    pass.bind(id);
    unwatch = sessions.hosts.get(id)!.watchExit(() => failed(new Error('会话进程退出了')));
    become('running');
    if (previous && previous.id !== id) await mailbox.migrateSession(scope, previous.id, runId).catch(onError);
    await mailbox.migrate(scope, { session: id, generation }, runId).catch(onError);
    return id;
  }
  function waitUsage(ready: Promise<void>, ms = 2_000): Promise<void> {
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      ready.then(finish, finish);
    });
  }
  const handoverDue = (id: string, usage: ContextUsage | undefined = sessions.contextUsage(owner, { id })) =>
    Boolean(sessions.tooLong(id) || usage?.usedTokens && usage.usedTokens >= Math.min(parts.threshold(), (usage.contextWindow || Infinity) * 0.8));
  const handoverNote = {
    pending: undefined as string | undefined,
    consuming: false,
    lastAt: undefined as string | undefined,
    async summaryOf(from: string, captured: number) {
      const bound = sessions.store.sessions.get(from);
      if (!bound || bound.id !== id || bound.butler?.generation !== captured) return undefined;
      return handoverText({ from, note: await sessions.writeNote(from, abort.signal) });
    },
  };
  function lifecycle(): Lifecycle {
    let sent: string | undefined, carried = false;
    return {
      async prepare() {
        sent = undefined;
        const { handbooks, book } = await books();
        if (carried && book === undefined) return;
        const session = sessions.store.sessions.get(id!);
        const changed = session?.firstMessage !== undefined && book !== undefined && session.butler?.book !== book;
        const current = changed && handbooks ? `手册已更新：以下面这份为准，前文里的旧手册作废。\n\n${handbooks}` : handbooks;
        const preface = [current, parts.brief?.(), splitLane(laneFile('LANE.md')).body, parts.addressBook()].filter(Boolean).join('\n\n');
        sent = book;
        if (handoverNote.pending) handoverNote.consuming = true;
        return { handbooks: preface, ...(handoverNote.pending ? { handover: handoverNote.pending } : {}) };
      },
      consumed() {
        const session = sent && id ? sessions.store.sessions.get(id) : undefined;
        if (session && session.butler!.book !== sent) sessions.store.update(session, { butler: { ...session.butler!, book: sent! } });
        if (handoverNote.consuming) {
          handoverNote.consuming = false;
          handoverNote.pending = undefined;
          handoverNote.lastAt = new Date().toISOString();
        }
        carried = true;
        return sent !== undefined;
      },
      ended(round) {
        const run = currentRun();
        if (pendingRemoval || (run && !runOpen(run))) { finishRemove(); return; }
        if (round.error || abort.signal.aborted) return;
        const decide = async () => {
          if (abort.signal.aborted) return;
          const bound = sessions.store.sessions.get(round.id);
          if (!bound || bound.id !== id || bound.butler?.generation !== generation) return;
          const captured = bound.butler.generation;
          if (handoverDue(round.id)) {
            await handover(round.id, captured);
            if (currentRun()?.status === 'needs_owner' && !abort.signal.aborted) await detach();
            return;
          }
          if (currentRun()?.status === 'needs_owner') await detach();
        };
        if (!round.usage) {
          if (!handoverDue(round.id) && currentRun()?.status !== 'needs_owner') return;
          const work = decide();
          switching = work;
          return work.finally(() => { if (switching === work) switching = undefined; });
        }
        const work = waitUsage(round.usage).then(decide);
        switching = work;
        return work.finally(() => { if (switching === work) switching = undefined; });
      },
    };
  }
  async function handover(from: string, captured: number) {
    try {
      const summary = await handoverNote.summaryOf(from, captured);
      if (!summary) return;
      handoverNote.pending = summary;
      handoverNote.consuming = false;
      await detach();
      const replaced = id;
      id = undefined;
      try {
        await attach();
      } finally {
        if (replaced) await mailbox.migrateSession(scope, replaced, runId).catch(onError);
      }
    } catch (error) {
      if (errorText(error) === 'output_truncated') return;
      if (!abort.signal.aborted && state !== 'no-model' && state !== 'restarting' && state !== 'stopped') failed(error);
    }
  }
  const driver = runButler({ ...scope, wi: runId, bus, guard, park,
    async turn({ prompt }) {
      if (switching) await switching;
      let current = await attach();
      if (switching) { await switching; current = await attach(); }
      const runtime = sessions.hosts.get(current);
      try {
        await sessions.turn(owner, { id: current, text: prompt, source: 'workflow-system' }, abort.signal);
        failures = 0;
      } catch (error) {
        if (runtime && sessions.hosts.get(current) === runtime) failed(error);
        throw error;
      }
    }, onError }, { ...parts, answers: { ...parts.answers,
    consume(of, answer) {
      parts.answers.consume(of, answer);
      letters();
    } } });
  function afresh() {
    clearTimeout(retry); retry = undefined; failures = 0; become('starting');
    return detach();
  }
  function end() {
    clearTimeout(retry); retry = undefined;
    abort.abort();
    driver.stop();
    return Promise.all([detach(), coming?.catch(() => {})]);
  }
  function finishRemove() {
    if (removed) return;
    removed = true;
    pendingRemoval = false;
    const ended = end().catch(onError).finally(() => ending.delete(ended));
    ending.add(ended);
    for (const session of allMatching()) {
      if (!session.archived) sessions.store.update(session, { archived: true });
    }
    onRemoved();
  }
  function requestRemove(force = false) {
    if (removed || (pendingRemoval && !force)) return;
    if (!force && id && sessions.hosts.get(id)?.status().running) { pendingRemoval = true; return; }
    finishRemove();
  }
  return { pair, driver, wi: runId, letters, attach: () => attach(), start: () => driver.start(),
    async checkStuck() {
      const host = id && state === 'running' && !switching ? sessions.hosts.get(id) : undefined;
      if (guard.slots.snapshot().paused || (host && !host.held && !host.backgroundRunning)) await driver.checkStuck().catch(onError);
    },
    async restart() {
      chosen = undefined;
      await afresh();
      await attach();
    },
    stop: end,
    rest: afresh,
    remove: (force = false) => requestRemove(force),
    get leaving() { return pendingRemoval; },
    view() {
      const session = id && state !== 'no-model' ? sessions.store.sessions.get(id) : undefined;
      const model = session?.requested?.model;
      return { cell: hub, project, wi: runId, state, reason, generation, sessionId: session?.id, cwd, lastHandoverAt: handoverNote.lastAt,
        harness: session?.harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id };
    } };
}
