import { mkdir } from 'node:fs/promises';
import { errorText, failure as refused, GoRawJSON, PfError } from '@polyforge/kernel';
import { RunsScope, handoverPrompt, object, reasonCode, type BackgroundTask, type TurnWord } from '@polyforge/contract';
import { claudeStepEnv } from '@polyforge/contract/host';
import { cleanup, cleanupBoundMs, commitTrailer, harnessDir, stepPath, stepTMP } from '../runtime/proc/index.ts';
import { claudeConfigDir, readClaudeSettingsEnv } from '@polyforge/settings/host';
import { codexStepHome } from '../codex-rpc.ts';
import { claudeBashTimeoutEnv, nodeCompileCacheDir, refreshStepAgentDir, stepAgentDir } from '../runtime/spawn/index.ts';
import { SessionHost, type DispatchBoundary } from '../host.ts';
import type { TurnRecordOptions } from '../turn-record.ts';
import { presets, stepAccess, type Access, type PresetId } from '../access/index.ts';
import type { Harness, Session, SessionInitialOptions, SessionStore } from '../store.ts';
import { usageReadyMark, type Adapter, type ImageAttachment, type InputSource, type NextDispatchInput, type RuntimeInput } from '../adapters/types.ts';
import type { Dispatch, EnvPolicy } from '../driver.ts';
import { classifyExitFacts } from '../exit-cause.ts';
import type { SessionListenerOptions } from '../agent-listeners.ts';
import type { createHarnessRegistry, HarnessFactsTable } from '../harness/registry.ts';
import { idleExitEligible, type TurnsHandovers } from './listeners.ts';
import type { Sharing } from './sharing.ts';
import { watchTurn, type TurnLimits, type WatchEvent } from './watch.ts';

export type SessionOptions = {
  state: string;
  workspace: string | (() => string);
  skill?: string;
  home?: string;
  adapters: Partial<Record<Harness, Adapter>> & { pi: Adapter; claude: Adapter };
  takeNextForDispatch?(input: { id: string; token: string; dispatch?: string }): Promise<NextDispatchInput | undefined>;
  stepAdapters?: Partial<Record<Harness, Adapter>>;
  limits?: TurnLimits | ((id: string) => TurnLimits);
  stayRound?(id: string): boolean;
  idleExit?: { after: number; every: number };
  lettersWait?(id: string): boolean;
  workspaceFor?(session: Session): string;
  onKilled?(): void;
  onBackground?(session: Session, task: BackgroundTask): void;
  publish?(topic: `session/${string}`, kind: 'session.row' | WatchEvent, data: Record<string, unknown>): void;
  facts?: HarnessFactsTable;
  workspaces?: {
    of(cwd: string): string | undefined;
    projects(path: string): Promise<string[]>;
    protectedPath(root: string): boolean;
    disabledAt(cwd: string): boolean | undefined;
    deletedAt(cwd: string): string | undefined;
    roots?(): readonly string[];
    bound?(): Promise<{ hub: string; project: string; workspace: string }[]>;
    pairs(): readonly { workspace: string; profile: string; project: string }[];
  };
  busyOutside?(path: string): number;
  initialOptions?(harness: Harness): SessionInitialOptions | undefined;
  publicByDefault?(): boolean;
  available?(harness: Harness): Promise<boolean>;
  onChange?(): void;
  onEnd?(id: string): void;
  onFork?(fork: Promise<Session>): void;
  onHandover?(from: string): Promise<void>;
  onTakeOver?(from: string, to: string, more: string): void;
  onNoModelLeft?(id: string, why: string): Promise<void>;
  onEnding?(session: Session, act: () => Promise<void>, why?: string): Promise<unknown>;
  stepOf?: TurnRecordOptions['stepOf'];
  wordOf?(session: string, letter: string): TurnWord | 'none' | undefined;
  /** The user spoke in it. */
  onPrompt?(id: string): void;
  spoken?(session: Session, said: { text: string; images: boolean; queued: boolean; asked?: number }): Promise<'answer' | 'continue' | undefined>;
  onHost?(id: string): void;
  workflowCopyDir?(id: string): string | undefined;
  listeners?: SessionListenerOptions; log?(line: string): void;
};

export type Principal = { readonly kind: string };
export type Ref = { id: string };
export type LifecycleRound = {
  id: string; token: string; source: InputSource; sendId?: string; dispatch?: string; text: string; error?: string;
  usage?: Promise<void>;
};
export type SessionPreface = { handbooks?: string; handover?: string };
export type SessionLifecycle = {
  prepare?(): Promise<SessionPreface | undefined> | SessionPreface | undefined;
  consumed?(): boolean | void;
  ended?(round: LifecycleRound): Promise<void> | void;
  hold?: Promise<void>;
};
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy; butler?: Session['butler'];
  lifecycle?: SessionLifecycle; access?: Access | PresetId } & Omit<SessionInitialOptions, 'access'>;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string;
  source?: InputSource; dispatch?: string };
export type Turn = {
  id: string; token: string; source: InputSource; sendId?: string; dispatch?: string;
  done: Promise<void>;
  submitted: Promise<void>;
};
export type AdmitResult =
  | { outcome: 'accepted'; turn: Turn }
  | { outcome: 'deferred'; reason: string; detail?: string; status?: number }
  | { outcome: 'refused'; reason: string; detail?: string; status?: number };
export type DeliveryResult = 'queued' | { accepted: true } | { accepted: false; deferred: true; reason: string };

export type Task = Pick<Start, 'harness' | 'cwd' | 'requested'> & Pick<Dispatch, 'env' | 'secrets'> & { text: string; maxTokens?: number };

export function refusal(error: unknown): never {
  if (error instanceof PfError || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw new PfError('', error instanceof Error ? error.message : String(error));
}

function settled(event: Record<string, unknown>) {
  return event.type === 'prompt_done' || event.type === 'agent_settled';
}

export function requireWorkflowHostSession(principal: Principal, item: Session): void {
  if (item.kind === 'workflow' && principal.kind !== 'user') {
    throw refused(403, '工作流会话仅限主机用户。', { accepted: false, ok: false, outcome: 'refused' });
  }
}

export async function cleanupDispatch(wiID: string, env: Dispatch['env']) {
  const { PF_DAEMON_ID: daemonID, PF_STEP_TOKEN: stepToken } = env;
  if (!wiID || !daemonID || !stepToken) return;
  const { err } = await cleanup({ wiID, daemonID, stepToken }, cleanupBoundMs);
  if (err) throw err;
}

export function admissionFailure(result: Extract<AdmitResult, { outcome: 'refused' }>): PfError {
  const status = result.status ?? 409;
  return refused(status, result.detail ?? result.reason, status >= 500 ? undefined : { accepted: false, reason: result.reason });
}
export function admissionDeferredFailure(result: Extract<AdmitResult, { outcome: 'deferred' }>): PfError {
  return refused(409, result.detail ?? result.reason, { accepted: false, reason: result.reason });
}
function admissionDetail(error: unknown): { reason: string; detail: string; status: number } {
  if (error instanceof PfError) return { reason: reasonCode(error) ?? 'refused', detail: error.detail, status: error.httpStatus };
  return { reason: 'refused', detail: error instanceof Error ? error.message : String(error), status: 500 };
}

const wakeGraceMs = 2_000;
const goOnText = '订阅额度恢复了，从停下的地方接着做；已经做完的不要重做。';
const resetSlackMs = 60_000;

export function createTurns(
  options: SessionOptions, store: SessionStore, harnessRegistry: ReturnType<typeof createHarnessRegistry>,
  lastButler: Sharing['lastButler'], forgetSeen: (id: string) => void,
  agentsFor: (session: Session) => RuntimeInput['agents'], handovers: TurnsHandovers,
) {
  const live = new Map<string, SessionHost>();
  const stopping = new Map<string, { closed: Promise<void>; cause?: string }>();
  const watches = new Map<string, ReturnType<typeof watchTurn>>();
  type Round = { turn: Turn; text: string; internal: boolean; resolve(): void; reject(error: Error): void; finished: boolean };
  const rounds = new Map<string, Round>();
  const waiting = new Map<string, { event: Record<string, unknown> }>();
  const spontaneous = new Set<string>();
  const holds = new Map<string, { until: number; timer: NodeJS.Timeout; due?: boolean }>();
  const backgroundEndedDuringRound = new Set<string>();
  const wakeTimers = new Map<string, NodeJS.Timeout>();
  type Waiter = { source: InputSource; seq: number; listener: () => void; internal?: boolean; steer?: boolean };
  const waiters = new Map<string, Waiter[]>();
  const sourceRank: Record<InputSource, number> = { 'workflow-system': 0, user: 1, agent: 2 };
  let waiterSeq = 0;
  const lifecycles = new Map<string, SessionLifecycle>();
  const paused = new Map<string, Set<Promise<void>>>();
  const stepAccesses = new WeakMap<SessionHost, Access>();
  const prefaces = new Set<string>();
  const restedAt = new Map<string, number>(), exits = new Map<string, Promise<void>>();
  const rested = (id: string) => { restedAt.set(id, Date.now()); };
  const watchStops = new Map<string, { promise: Promise<void>; stop(): void; stopped: boolean }>();
  const boundary: DispatchBoundary = {
    beforeSettle(id, turn) {
      if (!options.takeNextForDispatch) return Promise.resolve(undefined);
      const fetch = Promise.resolve()
        .then(() => options.takeNextForDispatch!({ id, token: turn.token, ...(turn.dispatch ? { dispatch: turn.dispatch } : {}) }))
        .then(next => next && typeof next.text === 'string' ? next : undefined, () => undefined);
      const stopped = watchStops.get(id);
      if (!stopped) return fetch;
      return Promise.race([fetch, stopped.promise.then(() => undefined)]);
    },
    stopped(id) {
      return watchStops.get(id)?.stopped === true;
    },
    requestStarted(id) {
      watches.get(id)?.requestStarted();
    },
  };
  function stopWatch(id: string) {
    const entry = watchStops.get(id);
    if (!entry) return;
    entry.stopped = true;
    entry.stop();
  }
  function clearWatchStops(id: string) {
    watchStops.delete(id);
  }
  function holdSession(id: string, promise: Promise<void>): void {
    const set = paused.get(id) ?? new Set<Promise<void>>();
    set.add(promise);
    paused.set(id, set);
    const release = () => {
      const current = paused.get(id);
      if (!current || !current.delete(promise)) return;
      if (!current.size) paused.delete(id);
      notifyAvailable(id);
    };
    void promise.then(release, release);
  }
  function installLifecycle(id: string, lifecycle: SessionLifecycle | undefined): void {
    if (!lifecycle) return;
    lifecycles.set(id, lifecycle);
    if (lifecycle.prepare) prefaces.add(id); else prefaces.delete(id);
    if (lifecycle.hold) holdSession(id, Promise.resolve(lifecycle.hold).catch(() => {}));
  }
  function hold(id: string, resetsAt: number) {
    clearTimeout(holds.get(id)?.timer);
    const until = live.get(id)?.leavesAccount ? Date.now() : resetsAt + resetSlackMs;
    const arm = () => setTimeout(() => {
      if (Date.now() >= until) goOn(id);
      else holds.get(id)!.timer = arm();
    }, Math.min(until - Date.now(), 2 ** 31 - 1));
    holds.set(id, { until, timer: arm() });
    watches.get(id)?.hold();
    options.publish?.(`session/${id}`, 'step.quota_wait', { id, until: new Date(until).toISOString() });
  }
  function takeHold(id: string): boolean {
    const held = holds.get(id);
    if (!held) return false;
    clearTimeout(held.timer);
    holds.delete(id);
    options.publish?.(`session/${id}`, 'step.quota_wait', { id });
    return true;
  }
  function goOn(id: string) {
    const held = holds.get(id);
    if (!held) return;
    held.due = true;
    void admitWith({ id, text: goOnText, source: 'workflow-system' }, rounds.get(id)?.internal === true);
  }
  function clearWatch(id: string) {
    watches.get(id)?.close();
    watches.delete(id);
    clearWatchStops(id);
  }
  function clearWakeTimer(id: string) {
    const timer = wakeTimers.get(id);
    if (timer) clearTimeout(timer);
    wakeTimers.delete(id);
  }
  function clearWake(id: string) {
    clearWakeTimer(id);
    backgroundEndedDuringRound.delete(id);
    spontaneous.delete(id);
  }
  function delayReconsider(id: string) {
    clearWakeTimer(id);
    const timer = setTimeout(() => {
      if (wakeTimers.get(id) === timer) wakeTimers.delete(id);
      reconsider(id);
    }, wakeGraceMs);
    timer.unref?.();
    wakeTimers.set(id, timer);
  }
  function notifyWaiters(id: string, select: (waiter: Waiter) => boolean, ready?: () => boolean) {
    const list = waiters.get(id);
    if (!list?.length) return;
    const ordered = [...list].filter(select).sort((a, b) => sourceRank[a.source] - sourceRank[b.source] || a.seq - b.seq);
    for (const waiter of ordered) {
      if (ready && !ready()) break;
      if (!waiters.get(id)?.includes(waiter)) continue;
      try { waiter.listener(); } catch {}
    }
  }
  function notifyAvailable(id: string) {
    rested(id);
    if (holds.get(id)?.due) return goOn(id);
    const ready = () => !rounds.has(id) && live.get(id)?.openingAvailable() !== false && !paused.has(id);
    if (!ready()) return;
    notifyWaiters(id, () => true, ready);
  }
  function notifyLifecycle(id: string) {
    if (rounds.has(id) || live.get(id)?.openingAvailable() === false) return;
    notifyWaiters(id, waiter => waiter.internal === true);
  }
  function notifySteer(id: string) {
    if (!live.has(id) || paused.has(id)) return;
    notifyWaiters(id, waiter => waiter.steer === true);
  }
  function onAvailable(id: string, source: InputSource, listener: () => void, internal = false, steer = false): () => void {
    const list = waiters.get(id) ?? [];
    const entry: Waiter = { source, seq: ++waiterSeq, listener, ...(internal ? { internal: true } : {}), ...(steer ? { steer: true } : {}) };
    list.push(entry);
    waiters.set(id, list);
    return () => {
      const current = waiters.get(id);
      if (!current) return;
      const left = current.filter(waiter => waiter !== entry);
      if (left.length) waiters.set(id, left); else waiters.delete(id);
    };
  }
  function settleRound(id: string, error?: string, usage?: Promise<void>, notify = true): boolean {
    const round = rounds.get(id);
    if (!round) return false;
    rounds.delete(id);
    if (round.finished) return false;
    round.finished = true;
    if (error) round.reject(new PfError('', error)); else round.resolve();
    const lifecycle = lifecycles.get(id);
    if (lifecycle?.ended && !round.internal) {
      let work: Promise<void> | void;
      try {
        work = lifecycle.ended({
          id: round.turn.id, token: round.turn.token, source: round.turn.source,
          ...(round.turn.sendId ? { sendId: round.turn.sendId } : {}),
          ...(round.turn.dispatch ? { dispatch: round.turn.dispatch } : {}),
          text: round.text, ...(error ? { error } : {}), ...(usage ? { usage } : {}),
        });
      } catch (failure) {
        work = Promise.reject(failure);
      }
      if (work && typeof (work as Promise<void>).then === 'function') {
        holdSession(id, Promise.resolve(work).catch(() => {}));
      }
    }
    if (notify) notifyAvailable(id);
    return true;
  }
  function session(id: string) {
    const item = store.sessions.get(id);
    if (!item) throw new PfError('', 'Session not found.');
    return item;
  }
  function active(id: string) {
    const host = live.get(id);
    if (!host) throw new PfError('', 'Session is not running.', new GoRawJSON('{"reason":"session-stopped"}'));
    return host;
  }
  function stop(_principal: Principal, { id }: Ref): Promise<void> {
    const item = store.sessions.get(id);
    if (item) requireWorkflowHostSession(_principal, item);
    return close(id);
  }
  function close(id: string, cause?: string): Promise<void> {
    const host = live.get(id);
    if (!host) return stopping.get(id)?.closed ?? Promise.resolve();
    live.delete(id);
    clearWake(id);
    clearWatch(id);
    lifecycles.delete(id);
    prefaces.delete(id);
    waiting.delete(id);
    takeHold(id);
    if (!settleRound(id, 'Session stopped.')) notifyAvailable(id);
    const closed = host.close().finally(() => stopping.delete(id));
    stopping.set(id, { closed, cause });
    return closed;
  }
  function supervisionCause(id: string, cause?: string) {
    const error = watches.get(id)?.failure();
    return cause === 'model_error' && error ? classifyExitFacts({ stderrTail: '', lastErrors: [error], turnError: true }) : cause;
  }
  const notByPage = () => refused(409, '启动智能体会话只能由主机启动。', { accepted: false });
  function refuseRetired({ id, butler }: Session): void {
    if (butler && lastButler(butler)!.id !== id) throw refused(409, '启动智能体会话已退役。', { accepted: false });
  }
  function hostFor(item: Session, profile: EnvPolicy = { kind: 'interactive' }): SessionHost {
    const { id, butler } = item;
    if ((item.dispatch ?? 'interactive') !== profile.kind) throw new PfError('', 'Session profile required.');
    const current = live.get(id);
    if (current) return current;
    const passive = butler && !profile.env;
    if (!passive) refuseRetired(item);
    const resolved = harnessRegistry.resolve(item.harness, item.dispatch ? 'step' : butler ? 'butler' : 'interactive');
    if (!resolved.ok) throw new PfError('', resolved.refusal);
    const adapter = resolved.adapter;
    let exitCause: string | undefined;
    const driver: Adapter = { ...adapter, async start(input) {
      if (passive) throw notByPage();
      if (profile.kind === 'interactive') return adapter.start({ ...input, agents: agentsFor(item), env: butler ? {
        ...profile.env, PF_ACTOR: 'butler', ...(butler.cell !== RunsScope.hub && { PF_PROFILE: butler.cell }), PF_BUTLER_PROJECT: butler.project,
        PF_BUTLER_WI: butler.wi, PF_SESSION_ID: id,
      } : profile.env });
      const env: Record<string, string> = { ...profile.env, NODE_COMPILE_CACHE: nodeCompileCacheDir(options.state) };
      if (env.PF_STEP) env.PF_COMMIT_TRAILER = commitTrailer(item.requested?.model?.id ?? '', item.harness);
      if (profile.capsuleDir) env.TMPDIR = await stepTMP(profile.capsuleDir);
      const { commandPath, stationPath, stepAgent } = profile;
      if (commandPath) {
        const pfDir = await harnessDir('pf', stationPath);
        const binary = (await adapter.taskLaunch?.())?.binary ?? resolved.facts.command;
        env.PATH = await stepPath({ commandPath, pfDir }, binary, stationPath);
      }
      switch (item.harness) {
        case 'pi':
          env.PI_CODING_AGENT_DIR = stepAgentDir(stepAgent ?? { harnessRoot: options.state });
          if (stepAgent) await refreshStepAgentDir(stepAgent);
          else await mkdir(env.PI_CODING_AGENT_DIR, { recursive: true, mode: 0o700 });
          break;
        case 'claude':
          Object.assign(env, claudeStepEnv(), claudeBashTimeoutEnv(await readClaudeSettingsEnv(claudeConfigDir()),
            Number(env.PF_TOOL_WINDOW_MS) || 0, false));
          break;
        case 'antigravity': break;
        case 'codex': env.CODEX_HOME = await codexStepHome(options.state); break;
        default: {
          const unhandled: never = item.harness;
          throw new PfError('', `Unsupported harness: ${String(unhandled)}`);
        }
      }
      return adapter.start({ ...input, dispatch: { ...profile, env }, onRecord: line => watches.get(id)?.feed(line),
        onEvent(event) {
          const message = event.type === 'message_end' && item.dispatch === 'step' ? object(event.message) : undefined;
          if (message?.role === 'assistant' && message.stopReason === 'error' && typeof message.errorMessage === 'string'
            && Array.isArray(message.content) && !message.content.length) {
            input.onEvent({ ...event, message: { ...message, content: [{ type: 'text', text: message.errorMessage.slice(0, 2000) }] } });
          } else input.onEvent(event);
        },
        onExit(error, diagnostic) {
          exitCause = classifyExitFacts({ stderrTail: diagnostic ?? '', lastErrors: [], turnError: false });
          input.onExit(error);
        },
      });
    } };
    const root = item.dispatch ? item.cwd : options.workspaceFor ? () => options.workspaceFor!(item) : options.workspace;
    if (passive) return new SessionHost(store, item, driver, root);
    const topic = `session/${id}` as const;
    let error: string | undefined, resetsAt: number | undefined;
    function finish(event: Record<string, unknown>, cause?: string) {
      const ready = (event as Record<symbol, unknown>)[usageReadyMark];
      const usage = ready instanceof Promise ? ready as Promise<void> : undefined;
      const current = rounds.get(id);
      const native = spontaneous.has(id);
      if (item.startedBy && paused.has(id)) store.update(item, { inFlight: true });
      const pending = waiting.get(id);
      // Pi ends a round twice: the second says nothing of how it went.
      const ended = current || error || event.type === 'agent_settled';
      const well = cause === undefined && !error && !event.truncated;
      if (!host.closed) handovers.quiet(id, ended || cause !== undefined ? well : undefined);
      if (ended && !item.kind && !item.dispatch && !item.startedBy && (!paused.has(id) || handovers.changing(id))) {
        handovers.ended(item, well, error && !host.stopped ? { error, resetsAt } : undefined);
      }
      if (!current && !native && pending && cause === undefined && !error) return;
      if (error && resetsAt && (current || native) && (watches.has(id) || butler)) {
        error = undefined;
        spontaneous.delete(id);
        hold(id, resetsAt);
        return;
      }
      if (holds.has(id) && !error && cause === undefined) {
        spontaneous.delete(id);
        goOn(id);
        return;
      }
      if (item.dispatch === 'step' && watches.has(id) && !error && cause === undefined && (current || native)) {
        const endedDuringRound = backgroundEndedDuringRound.delete(id);
        if (endedDuringRound) delayReconsider(id);
        const stay = options.stayRound?.(id) === true;
        if (host.backgroundRunning || endedDuringRound || wakeTimers.has(id) || stay) {
          spontaneous.delete(id);
          waiting.set(id, { event });
          watches.get(id)?.waiting();
          if (current) settleRound(id, undefined, usage);
          else notifyAvailable(id);
          error = undefined;
          return;
        }
      }
      takeHold(id);
      const hadWatch = watches.has(id);
      const turnFailure = error ?? cause ?? (current?.internal && event.truncated ? 'output_truncated' : undefined);
      const settledRound = current ? settleRound(id, turnFailure, usage, !hadWatch) : false;
      error = undefined;
      waiting.delete(id);
      spontaneous.delete(id);
      if (hadWatch) {
        clearWake(id);
        clearWatch(id);
        const endCause = cause ?? (event.truncated ? 'output_truncated' : 'ended_without_result');
        options.publish?.(topic, 'step.ended', { ...event, id, cause: endCause });
      }
      if (hadWatch || !settledRound) notifyAvailable(id);
    }
    const host = new SessionHost(store, item, driver, root, {
      onKilled: options.onKilled,
      boundaryPort: boundary,
      onDeliverable: () => notifySteer(id),
      wordOf: letter => handovers.listenerWordOf(letter) ?? options.wordOf?.(id, letter),
      turnRecord: { state: options.state, stepOf: options.stepOf },
      onBackground(task) {
        options.onBackground?.(item, task);
        if (task.status === 'running' || live.get(id) !== host) return;
        if (host.status().running) backgroundEndedDuringRound.add(id);
        delayReconsider(id);
        if (!host.closed) handovers.quiet(id);
      },
      onRow(event) {
        if (live.get(id) !== host) return;
        rested(id);
        if (event.type === 'agent_start' && waiting.has(id) && !rounds.has(id) && !spontaneous.has(id)) {
          spontaneous.add(id);
          watches.get(id)?.requestStarted();
        }
        options.publish?.(topic, 'session.row', event);
        if (event.type === 'prompt_error') {
          error = String(event.errorMessage ?? 'Prompt failed.');
          resetsAt = typeof event.resetsAt === 'number' ? event.resetsAt : undefined;
        }
        if (settled(event)) finish(event, event.interrupted ? exitCause ?? 'exit_other' : event.aborted ? 'aborted'
          : error ? classifyExitFacts({ stderrTail: '', lastErrors: [watches.get(id)?.failure() || error], turnError: true }) : undefined);
      },
      onIdle() {
        notifyLifecycle(id);
        notifyAvailable(id);
        handovers.idle(id);
      },
    });
    live.set(id, host);
    if (profile.kind === 'step') stepAccesses.set(host, stepAccess(profile.access));
    options.onHost?.(id);
    host.watchExit(() => {
      if (live.get(id) !== host) return;
      if (item.dispatch || butler) live.delete(id);
      finish({}, exitCause ?? 'exit_other');
    });
    return host;
  }
  async function resume(principal: Principal,
    { id, profile, lifecycle }: Ref & { profile?: EnvPolicy; lifecycle?: SessionLifecycle }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const item = session(id);
    requireWorkflowHostSession(principal, item);
    if (stopping.has(id)) await stopping.get(id)!.closed;
    installLifecycle(id, lifecycle);
    const host = hostFor(item, profile);
    try {
      await host.resume();
      signal?.throwIfAborted();
      return { ...item };
    } catch (error) {
      if (live.get(id) === host) await stop(principal, { id });
      return refusal(error);
    }
  }
  async function start(principal: Principal, input: Start, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const dispatch = input.profile?.kind === 'interactive' ? undefined : input.profile?.kind;
    if (dispatch && input.butler) throw new PfError('', 'A step cannot be a butler.');
    const kind = input.butler && { kind: 'butler' as const, butler: input.butler };
    const staged = store.stage(input.harness, input.cwd, { requested: input.requested, access: dispatch ? undefined : typeof input.access === 'string' ? presets[input.access] : input.access,
      public: input.butler && lastButler(input.butler)?.public }, kind, dispatch);
    try { staged.publish(); } catch (error) { staged.discard(); throw error; }
    try { return await resume(principal, { id: staged.id, profile: input.profile, ...(input.lifecycle ? { lifecycle: input.lifecycle } : {}) }, signal); }
    catch (error) { store.remove(staged.id); throw error; }
  }
  function ensureStepWatch(item: Session) {
    if (item.dispatch !== 'step') return;
    const { id } = item;
    if (watches.has(id)) return;
    const limits = typeof options.limits === 'function' ? options.limits(id) : options.limits;
    const adapter = options.stepAdapters?.[item.harness] ?? options.adapters[item.harness];
    const protocol = adapter?.protocol ?? item.harness;
    const decided = Promise.withResolvers<void>();
    watchStops.set(id, { promise: decided.promise, stop: decided.resolve, stopped: false });
    watches.set(id, watchTurn(protocol, limits ?? {}, (event, cause) => {
      if (event === 'step.ended') {
        cause = supervisionCause(id, cause);
        stopWatch(id);
        if (!settleRound(id, cause)) notifyAvailable(id);
        void close(id, cause);
      } else if (event === 'step.overtime') {
        stopWatch(id);
      }
      options.publish?.(`session/${id}`, event, { id, cause });
    }));
  }
  function reconsider(id: string): void {
    if (holds.has(id)) {
      if (live.get(id)?.leavesAccount) goOn(id);
      return;
    }
    const entry = waiting.get(id);
    if (!entry) return;
    const host = live.get(id);
    if (!host) { waiting.delete(id); return; }
    if (host.status().running || rounds.has(id) || spontaneous.has(id)) return;
    if (host.backgroundRunning || options.stayRound?.(id) === true) return;
    waiting.delete(id);
    clearWake(id);
    if (watches.has(id)) {
      clearWatch(id);
      const endCause = entry.event.truncated ? 'output_truncated' : 'ended_without_result';
      options.publish?.(`session/${id}`, 'step.ended', { ...entry.event, id, cause: endCause });
    }
    notifyAvailable(id);
  }
  function promote(id: string): void {
    const item = store.sessions.get(id);
    const watch = watches.get(id);
    if (!item || item.dispatch !== 'step' || !live.has(id) || !watch) return;
    const limits = typeof options.limits === 'function' ? options.limits(id) : options.limits;
    watch.updateLimits(limits ?? {});
  }
  /** The local slot is reserved synchronously before any external I/O. */
  function admit(input: Delivery): AdmitResult | Promise<AdmitResult> {
    return admitWith(input, false);
  }
  function admitWith(input: Delivery, internal: boolean): AdmitResult | Promise<AdmitResult> {
    const item = store.sessions.get(input.id);
    if (!item) return { outcome: 'refused', reason: 'session-not-found', detail: 'Session not found.', status: 404 };
    if (!internal && item.archived && !item.butler) {
      return { outcome: 'refused', reason: 'session-archived', detail: '会话已归档。', status: 409 };
    }
    const host = live.get(input.id);
    if (!host) return { outcome: 'refused', reason: 'not-running', detail: 'Session is not running.', status: 409 };
    const source = input.source ?? 'user';
    if (!internal && paused.has(input.id)) {
      return { outcome: 'deferred', reason: 'lifecycle', detail: '会话正在切换，暂不受理普通输入。' };
    }
    if (source !== 'user' && holds.has(input.id) && !holds.get(input.id)!.due) {
      return { outcome: 'deferred', reason: 'session-busy', detail: '在等订阅额度，恢复后再送。' };
    }
    const userInterjection = input.mode !== undefined && (input.source === undefined || input.source === 'user' ||
      (input.source === 'agent' && item.dispatch === 'step'));
    if (userInterjection) {
      return host.deliver(input.text, input.mode!, input.images ?? [], input.sendId).then(() => {
        const current = rounds.get(input.id);
        const turn: Turn = current?.turn ?? {
          id: input.id, token: 'interjection', source,
          ...(input.sendId ? { sendId: input.sendId } : {}),
          done: Promise.resolve(), submitted: Promise.resolve(),
        };
        return { outcome: 'accepted' as const, turn };
      }, error => ({ outcome: 'refused' as const, ...admissionDetail(error) }));
    }
    const lifecycle = !internal && prefaces.has(input.id) ? lifecycles.get(input.id) : undefined;
    const preface = lifecycle && (async () => {
      let prepared: SessionPreface | undefined;
      try { prepared = await lifecycle.prepare!(); } catch {}
      const handbooks = source === 'workflow-system' && !item.butler ? undefined : prepared?.handbooks;
      return [handbooks, prepared?.handover].filter(Boolean).join('\n\n');
    });
    const reservation = host.reserve({ ...input, ...(preface ? { preface } : {}), source });
    if (reservation.outcome === 'deferred') return reservation;
    if (reservation.outcome === 'refused') return { ...reservation, status: 409 };
    const wasWaiting = waiting.delete(input.id);
    if (wakeTimers.has(input.id)) backgroundEndedDuringRound.add(input.id);
    clearWakeTimer(input.id);
    spontaneous.delete(input.id);
    if (item.dispatch === 'step') ensureStepWatch(item);
    const done = Promise.withResolvers<void>();
    void done.promise.catch(() => {});
    const turn: Turn = { id: input.id, token: reservation.token, source, ...(input.sendId ? { sendId: input.sendId } : {}),
      ...(input.dispatch ? { dispatch: input.dispatch } : {}), done: done.promise, submitted: Promise.resolve() };
    const held = takeHold(input.id);
    const stopped = held && rounds.get(input.id);
    if (stopped) done.promise.then(stopped.resolve, stopped.reject);
    const round: Round = { turn, text: input.text, internal, resolve: done.resolve, reject: done.reject, finished: false };
    rounds.set(input.id, round);
    if (wasWaiting || held) watches.get(input.id)?.requestStarted();
    try { turn.submitted = reservation.start(() => {
      if (!lifecycle || lifecycles.get(input.id) !== lifecycle) return;
      if (lifecycle.consumed?.() !== false) prefaces.delete(input.id);
    }); }
    catch (error) {
      settleRound(input.id, error instanceof PfError ? error.detail : error instanceof Error ? error.message : String(error));
      return { outcome: 'refused' as const, ...admissionDetail(error) };
    }
    turn.submitted.catch(error => {
      if (rounds.get(input.id) === round) {
        settleRound(input.id, error instanceof PfError ? error.detail : errorText(error));
      }
    });
    return { outcome: 'accepted' as const, turn };
  }
  function acquire(input: Delivery, signal?: AbortSignal, internal = false): Promise<{ outcome: 'accepted'; turn: Turn }> {
    return new Promise((resolve, reject) => {
      let unsubscribe: (() => void) | undefined;
      let inFlight = false;
      const cleanup = () => { unsubscribe?.(); unsubscribe = undefined; signal?.removeEventListener('abort', aborted); };
      const aborted = () => {
        cleanup();
        try { signal?.throwIfAborted(); } catch (error) { reject(error); }
      };
      const onError = (error: unknown) => { inFlight = false; cleanup(); reject(error); };
      const onResult = (result: AdmitResult) => {
        inFlight = false;
        if (result.outcome === 'accepted') { cleanup(); resolve(result); return; }
        if (result.outcome === 'refused') {
          cleanup();
          reject(admissionFailure(result));
          return;
        }
        if (!unsubscribe) {
          unsubscribe = onAvailable(input.id, input.source ?? 'user', attempt, internal);
          attempt();
        }
      };
      const attempt = () => {
        if (signal?.aborted) { aborted(); return; }
        if (inFlight) return;
        inFlight = true;
        try {
          const result = admitWith(input, internal);
          if (result instanceof Promise) result.then(onResult, onError);
          else onResult(result);
        } catch (error) { onError(error); }
      };
      signal?.addEventListener('abort', aborted, { once: true });
      attempt();
    });
  }
  async function deliver(_principal: Principal, input: Delivery, signal?: AbortSignal): Promise<DeliveryResult> {
    signal?.throwIfAborted();
    const host = active(input.id);
    const item = session(input.id);
    requireWorkflowHostSession(_principal, item);
    const source = input.source ?? 'user';
    if (host.status().running) {
      if (input.source !== undefined && input.source !== 'user') {
        return { accepted: false, deferred: true, reason: 'session-busy' };
      }
      const mode = input.mode ?? 'steer';
      const result = await admit({ ...input, mode, source });
      if (result.outcome === 'accepted') return 'queued';
      if (result.outcome === 'deferred') return { accepted: false, deferred: true, reason: result.reason };
      throw admissionFailure(result);
    }
    const { mode: _mode, ...opening } = input;
    const result = await admit({ ...opening, source });
    if (result.outcome === 'accepted') {
      await result.turn.submitted;
      return { accepted: true };
    }
    if (result.outcome === 'deferred') return { accepted: false, deferred: true, reason: result.reason };
    throw admissionFailure(result);
  }
  async function turn(principal: Principal, input: Delivery, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { id } = input;
    requireWorkflowHostSession(principal, session(id));
    const source = input.source ?? 'workflow-system';
    let admitted: { turn: Turn } | undefined;
    const cancel = () => { if (admitted) void stop(principal, input); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      admitted = await acquire({ ...input, source }, signal);
      if (signal?.aborted) { void stop(principal, input); signal.throwIfAborted(); }
      await admitted.turn.done;
    } catch (error) { return refusal(error); }
    finally { signal?.removeEventListener('abort', cancel); }
  }
  async function lifecycleTurn(principal: Principal, input: Ref & { text: string }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    requireWorkflowHostSession(principal, session(input.id));
    let admitted: { turn: Turn } | undefined;
    const cancel = () => { if (admitted) void stop(principal, input); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      admitted = await acquire({ ...input, source: 'workflow-system' }, signal, true);
      if (signal?.aborted) { void stop(principal, input); signal.throwIfAborted(); }
      await admitted.turn.done;
    } catch (error) { return refusal(error); }
    finally { signal?.removeEventListener('abort', cancel); }
  }

  /** The host's own word to a session it holds; it waits for no one else. */
  const say = (input: { id: string; text: string; sendId: string }) => acquire({ ...input, source: 'agent' }, undefined, true);

  /** Has the session write its handover note, and gives what it said. */
  async function writeNote(id: string, signal?: AbortSignal): Promise<string> {
    const mark = store.history(id, 1).entryIds.at(-1);
    await lifecycleTurn({ kind: 'user' }, { id, text: handoverPrompt }, signal);
    let page = store.history(id, 100);
    if (mark && !page.entryIds.includes(mark)) page = store.history(id, Number.MAX_SAFE_INTEGER);
    const at = mark ? page.entryIds.lastIndexOf(mark) : -1;
    const said = page.messages.slice(at + 1).flatMap(message => message && 'role' in message && message.role === 'assistant' ? message.content : []);
    return said.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n');
  }

  function sessionBusy(id: string): boolean {
    const host = live.get(id);
    const status = host?.status();
    return Boolean(status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning || paused.has(id));
  }

  const idleExit = options.idleExit ?? { after: 600_000, every: 60_000 };
  function letterWaits(id: string): boolean {
    try { return options.lettersWait?.(id) ?? false; }
    catch (error) { process.stderr.write(`${id}: ${errorText(error)}\n`); return true; }
  }
  setInterval(() => {
    for (const [id, host] of live) {
      if (!idleExitEligible(store.sessions.get(id)!, handovers.onDuty(id)) || host.gone) continue;
      if (sessionBusy(id) || host.stopRefusal('交接') || host.backgroundTasks().length || letterWaits(id)) rested(id);
      else if (Date.now() - restedAt.get(id)! >= idleExit.after) {
        const exit = host.stopFor('停下')
          .catch(error => { process.stderr.write(`${id}: ${errorText(error)}\n`); })
          .finally(() => exits.delete(id));
        exits.set(id, exit);
      }
    }
  }, idleExit.every).unref();
  async function exited(id: string): Promise<void> {
    rested(id);
    const going = exits.get(id);
    if (!going) return;
    await going;
    if (session(id).archived && !session(id).butler) throw refused(409, '会话已归档。', { accepted: false });
  }

  function drop(id: string): void {
    live.get(id)?.close();
    live.delete(id);
    clearWake(id);
    lifecycles.delete(id);
    prefaces.delete(id);
    waiting.delete(id);
    paused.delete(id);
    const pending = waiters.get(id);
    waiters.delete(id);
    restedAt.delete(id);
    clearWatchStops(id);
    options.onEnd?.(id);
    forgetSeen(id);
    store.remove(id);
    if (!pending?.length) return;
    const ordered = [...pending].sort((a, b) => sourceRank[a.source] - sourceRank[b.source] || a.seq - b.seq);
    for (const waiter of ordered) {
      try { waiter.listener(); } catch {}
    }
  }

  return {
    start, stop, resume, turn, writeNote, say, holdSession, admit, onAvailable, hosts: live, hostFor, refuseRetired, notByPage, session, active, sessionBusy, exited, drop,
    hostOf: (id: string) => live.get(id), accessOf: ({ id, access }: Session) => stepAccesses.get(live.get(id)!) ?? access, switching: (id: string) => paused.has(id),
    /** Who has the session now, once no handover to it is under way. */
    async settled(id: string): Promise<string> {
      for (let held; (held = [...paused].find(([other]) => store.heir(other) === store.heir(id)));) await Promise.all(held[1]);
      return store.heir(id);
    },
    deadlineCause: (id: string, budgetMs: number) => stopping.get(id)?.cause ?? supervisionCause(id, watches.get(id)?.deadlineCause(budgetMs)),
    progress: (id: string) => watches.get(id)?.progress(),
    quotaUntil: (id: string) => holds.get(id)?.until,
    heldMs: (id: string) => watches.get(id)?.heldMs() ?? 0,
    retryQuota: () => { for (const id of holds.keys()) reconsider(id); },
    endQuotaWait: (id: string) => { if (takeHold(id)) settleRound(id); },
    deliver: (...args: Parameters<typeof deliver>) => deliver(...args).catch(refusal),
    close: (id: string, cause?: string) => close(id, cause), reconsider, promote,
  };
}
export type Turns = ReturnType<typeof createTurns>;
