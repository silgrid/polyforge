import { mkdir } from 'node:fs/promises';
import { cleanup, cleanupBoundMs, commitTrailer, harnessDir, linkStepTMP, stepPath, stepTMPDir, stepTMPLink } from './src/runtime/proc/index.ts';
import { claudeStepEnv } from '@polyforge/contract/host';
import { claudeBashTimeoutEnv, readClaudeSettingsEnv, claudeConfigDir, nodeCompileCacheDir,
  refreshStepAgentDir, stepAgentDir } from './src/runtime/spawn/index.ts';
import { existsSync, unlinkSync } from 'node:fs';
import { failure as refused, PfError } from '@polyforge/kernel';
import { backgroundId, harnessFacts, matchWorkspace, object, type BackgroundTask, type WorkflowSessionView } from '@polyforge/contract';
import { authorizedCwd } from '@polyforge/settings/service';
import { SessionHost } from './src/host.ts';
import { SessionStore, isHarness, maxSessionTitle, validId, validTitle, validWorkflowKey, type Harness, type Session, type SessionInitialOptions } from './src/store.ts';
import { claudeTranscript } from './src/adapters/claude-fork.ts';
import { claudeBackgroundTranscript } from './src/claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, removePiBackground, stopPiBackground } from './src/pi-background.ts';
import { steerMessage, steerPiSubagent } from './src/pi-steer.ts';
import { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from './src/pi-worktree.ts';
import { forkSession, rewindSession } from './src/fork.ts';
import { usageReadyMark } from './src/adapters/types.ts';
import type { Adapter, ImageAttachment, InputSource, NextDispatchInput } from './src/adapters/types.ts';
import type { DispatchBoundary, HostReservation } from './src/host.ts';
import type { Dispatch, EnvPolicy } from './src/driver.ts';
import { watchTurn, type TurnLimits, type WatchEvent } from './src/service/watch.ts';
import { classifyExitFacts } from './src/task/classify.ts';
import { onAccountInUse, runTask, taskArgs, taskEnvironment } from './src/task/dispatch.ts';
import { recordPage } from './src/model/index.ts';
import { createHarnessRegistry, type HarnessFactsTable } from './src/harness/registry.ts';
import { agyNetworkRefusal } from './src/access/antigravity.ts';

export type { Adapter, ImageAttachment, InputSource, NextDispatchInput, RuntimeInput, Runtime } from './src/adapters/types.ts';
export type { Harness, Session, ButlerSessionKey, WorkflowSessionKey } from './src/store.ts';
export type { WorkflowSessionView } from '@polyforge/contract';
export { SessionHost };
export { isHarness, maxSessionTitle, validId, validTitle } from './src/store.ts';
export { forkSession, rewindSession } from './src/fork.ts';
export { createHarnessInstructions, maxInstructionsRequestBytes } from './src/harness-instructions.ts';
export { createSessionDefaults } from './src/session-defaults.ts';
export { createSubagentSettings, claudeSettings } from './src/subagent-settings.ts';
export { claudeTranscript } from './src/adapters/claude-fork.ts';
export { accountProviders, createHarnessAccounts, maxSignInRequestBytes } from './src/harness/account/index.ts';
export { createHarnessQuota } from './src/harness/quota/index.ts';
export { agyCommandEnv, agyManagedEnv, withAgyEnv } from './src/runtime/proc/env.ts';
export { agyInstructionsLocation, agyInstructionsPath } from './src/harness-instructions.ts';
export { agySkillDirectory, agySkillTarget } from './src/session-skills.ts';
export { claudeBackgroundTranscript } from './src/claude-background.ts';
export { piOutputLimit, piTranscriptRows, removePiBackground } from './src/pi-background.ts';
export { steerMessage } from './src/pi-steer.ts';
export { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from './src/pi-worktree.ts';
export { linkSessionSkills, skillProblems } from './src/session-skills.ts';
export { polyforgeDataRoot, STEP_WORKSPACE_RULES_ENV } from './src/pi-extensions/common.ts';
export type { Dispatch } from './src/driver.ts';
export type { StepAccess, Access } from './src/access/index.ts';
export { createPiAdapter } from './src/adapters/pi.ts';
export { createClaudeAdapter } from './src/adapters/claude.ts';
export { createAcpAdapter } from './src/adapters/acp.ts';
export { createHarnesses, savedRegistry, minimumHarnessVersions, minimumAgyVersion } from './src/harnesses.ts';
export type {
  AgyInstaller, AgyInstallInput, AgyInstallResult, AntigravityRow, AntigravitySource,
} from './src/harnesses.ts';
export { nodeCompileCacheEnv } from './src/compile-cache.ts';
export { DeliveryRefused } from './src/adapters/types.ts';
export {
  StateRunning, StateCompleted, StateCapped, ErrorTransientCapped, ErrLimit, ErrNotFound, ErrNotRunning,
  Manager, ReporterMachine, promptSummary, reportTail, ReportsDirName, StuckError, Task as TaskRecord,
  type RunOutcome, type RunSpec, ExecRunner,
  type Config as TaskConfig, Slots as TaskSlots, terminal, ErrClosed, ErrorCancelled, StateFailed, StateInterrupted,
  Store as TaskStore, type Runner as TaskRunner, type SpawnSpec as TaskSpawnSpec,
} from './src/task/index.ts';
export { type Defaults as TaskDefaults } from './src/supervise/index.ts';
export { EnvCellTargets } from './src/spawn/index.ts';
export { stepEnvVars, reapOrphans } from './src/runtime/proc/index.ts';
export { claudeConfigDir, stepAgentDir, syncStepAgentDir } from './src/runtime/spawn/stepagentdir.ts';
export { type TurnLimits };
export { parseCandidate, conciseRule, taskProhibitedActions } from './src/harness/index.ts';
export { createHarnessRegistry, resolveHarness, useRefusal } from './src/harness/registry.ts';
export {
  antigravityId, agyCommand, antigravityFacts, antigravityDefaultMode, antigravityModes,
  AntigravitySystemPromptAppend, createAntigravityAdapter, createAntigravityRegistration,
  type AntigravityRegistration,
} from './src/harness/antigravity.ts';
export { agyNetworkRefusal, agySessionRefusal, agyStepRefusal, agyToolClass, agyPermission, antigravityPolicy } from './src/access/antigravity.ts';
export { AgyTaskParser, AgyTaskTranslator, agyUsageTotal } from './src/parse/agy-task.ts';
export { agyStepEnv, stepEnv, stepPath, type HubTarget, type StepEnv } from './src/runtime/proc/stepenv.ts';
export { journalBytes, journalEvents } from './src/host.ts';
export { SessionStore } from './src/store.ts';
export { allowAll, presets, sameAccess, normalize as normalizeAccess, compilePiSession } from './src/access/index.ts';
export { createPiExtensions } from './src/pi-extensions.ts';
export { reasons as policyReasons } from './src/pi-extensions/policy/policy.ts';
export type { PiExtensionStatus } from './src/pi-extensions.ts';
export { listPiForkAnchors, rewindPiSession } from './src/adapters/pi-fork.ts';
export { claudeRewindPoint, listClaudeForkEntries } from './src/adapters/claude-fork.ts';
export { SESSION_RULES, WORKFLOW_RULES, sessionRules } from './src/adapters/session-rules.ts';
export { workflowAccess } from './src/workflow.ts';
export { projectNotice } from './src/store.ts';
export { subagentProjection } from './src/tool-projection.ts';
export { steerPiSubagent } from './src/pi-steer.ts';
export { permissionChoice, permissionPresets, permissionRefusal, postedAccess, storedAccess } from './src/permissions.ts';
export { readTypes, typesNameDefault, compileClaudeAgents, publishClaudeAgents, typesSnapshot, writeType } from './src/subagent-types.ts';
export { claudeSubagentsFile, isClaudeModelId, isClaudeSubagentLimit, CLAUDE_SUBAGENT_LIMIT } from './src/adapters/claude-subagents.ts';
export { subagentSettingsFile, isSubagentLimit, SUBAGENT_LIMIT } from './src/pi-extensions/subagents/settings.ts';
export { stopPiBackground, piBackgroundOutput, piBackgroundTranscript } from './src/pi-background.ts';

export type SessionOptions = {
  state: string;
  workspace: string | (() => string);
  adapters: Partial<Record<Harness, Adapter>> & { pi: Adapter; claude: Adapter };
  /** Station-injected lookup of the next input for a live Step dispatch at a continuable response boundary. */
  takeNextForDispatch?(input: { id: string; token: string; dispatch?: string }): Promise<NextDispatchInput | undefined>;
  stepAdapters?: Partial<Record<Harness, Adapter>>;
  limits?: TurnLimits | ((id: string) => TurnLimits);
  /** Whether a step reply that ended normally waits for a wake; a running background task waits regardless. */
  stayRound?(id: string): boolean;
  workspaceFor?(session: Session): string;
  onKilled?(): void;
  onBackground?(session: Session, task: BackgroundTask): void;
  publish?(topic: `session/${string}`, kind: 'session.row' | WatchEvent, data: Record<string, unknown>): void;
  /** Test-injected harness facts table; the production table is the closed set from @polyforge/contract. */
  facts?: HarnessFactsTable;
  /** The workspace registry facts the session routes check (placement P17; the station passes its registry). */
  workspaces?: {
    of(cwd: string): string | undefined;
    protectedPath(root: string): boolean;
    disabledAt(cwd: string): boolean | undefined;
    deletedAt(cwd: string): string | undefined;
    /** The registered workspaces worktrees may live in. */
    roots?(): readonly string[];
  };
  /** What else holds a workspace back besides its sessions (its open terminals); its count names them. */
  busyOutside?(path: string): number;
  /** A new session's saved defaults (the settings page's). */
  initialOptions?(harness: Harness): SessionInitialOptions | undefined;
  /** Whether a harness can start now; unavailable ones refuse the create. */
  available?(harness: Harness): Promise<boolean>;
  /** A session was added, changed or removed. */
  onChange?(): void;
  /** A session's streams end (the station's event streams). */
  onEnd?(id: string): void;
  /** A fork in flight, for whoever awaits outstanding work at close. */
  onFork?(fork: Promise<Session>): void;
  /** The directory of a workflow edit copy, undefined once the copy is gone; ensure asks again after waiting for a harness. */
  workflowCopyDir?(id: string): string | undefined;
};

type Principal = { readonly kind: string };
type Ref = { id: string };
export type LifecycleRound = {
  id: string; token: string; source: InputSource; sendId?: string; dispatch?: string; text: string; error?: string;
  /** The round's asynchronous usage refresh, when the adapter exposes one. */
  usage?: Promise<void>;
};
/** Text prepared for the first accepted business input; non-butler workflow-system input skips handbooks. */
export type SessionPreface = { handbooks?: string; handover?: string };
/**
 * A session's injected lifecycle: `prepare` builds the preface of the first input after an attach, once that input holds
 * the session; `consumed` runs when it was accepted and answers false to have the next input prepare again;
 * `ended` runs at each normal business round end and may hold ordinary admission with its returned work; `hold` pauses
 * a session from attach until it resolves.
 */
export type SessionLifecycle = {
  prepare?(): Promise<SessionPreface | undefined> | SessionPreface | undefined;
  consumed?(): boolean | void;
  ended?(round: LifecycleRound): Promise<void> | void;
  hold?: Promise<void>;
};
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy; butler?: Session['butler'];
  lifecycle?: SessionLifecycle } & SessionInitialOptions;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string;
  source?: InputSource; dispatch?: string };
export type Turn = {
  id: string; token: string; source: InputSource; sendId?: string; dispatch?: string;
  /** Resolves when this local round finishes normally; rejects with its failure or stop cause. */
  done: Promise<void>;
  /** Resolves once the initial prompt write was accepted into the runtime (or failed and settled). */
  submitted: Promise<void>;
};
export type AdmitResult =
  | { outcome: 'accepted'; turn: Turn }
  | { outcome: 'deferred'; reason: string; detail?: string; status?: number }
  | { outcome: 'refused'; reason: string; detail?: string; status?: number };
export type DeliveryResult = 'queued' | { accepted: true } | { accepted: false; deferred: true; reason: string };

export type Task = Pick<Start, 'harness' | 'cwd' | 'requested'> & Pick<Dispatch, 'env' | 'secrets'> & { text: string; maxTokens?: number };

function refusal(error: unknown): never {
  if (error instanceof PfError || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw new PfError('', error instanceof Error ? error.message : String(error));
}

function settled(event: Record<string, unknown>) {
  return event.type === 'prompt_done' || event.type === 'agent_settled';
}

/** Workflow sessions belong to the host user alone; devices, steps and tasks never open or drive them. */
function requireWorkflowHost(principal: Principal): void {
  if (principal.kind !== 'user') throw refused(403, '工作流会话仅限主机用户。', { ok: false, outcome: 'refused' });
}
function requireWorkflowHostSession(principal: Principal, item: Session): void {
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

// Pi's background completion wakes the idle session on its own next poll; leave it time to start that reply.
const wakeGraceMs = 2_000;
/** What a turn stopped by a used-up allowance is told once there is some again. */
const goOnText = '订阅额度恢复了，从停下的地方接着做；已经做完的不要重做。';
/** Past the reset, which is told to the second by another clock. */
const resetSlackMs = 60_000;

export function sessions(options: SessionOptions) {
  const store = new SessionStore(options.state);
  store.onChange = () => options.onChange?.();
  const harnessRegistry = createHarnessRegistry(options.adapters, options.stepAdapters, options.facts);
  const harnessFact = (harness: Harness) => options.facts?.[harness] ?? harnessFacts[harness];
  const live = new Map<string, SessionHost>();
  const stopping = new Map<string, { closed: Promise<void>; cause?: string }>();
  const watches = new Map<string, ReturnType<typeof watchTurn>>();
  type Round = { turn: Turn; text: string; internal: boolean; resolve(): void; reject(error: Error): void; finished: boolean };
  const rounds = new Map<string, Round>();
  const waiting = new Map<string, { event: Record<string, unknown> }>();
  const spontaneous = new Set<string>();
  /** Where a used-up allowance stopped a turn: it goes on at `until`; `due` once it only waits for the session to be free. */
  const holds = new Map<string, { until: number; timer: NodeJS.Timeout; due?: boolean }>();
  const backgroundEndedDuringRound = new Set<string>();
  const wakeTimers = new Map<string, NodeJS.Timeout>();
  type Waiter = { source: InputSource; seq: number; listener: () => void; internal?: boolean; steer?: boolean };
  const waiters = new Map<string, Waiter[]>();
  const sourceRank: Record<InputSource, number> = { 'workflow-system': 0, user: 1, agent: 2 };
  let waiterSeq = 0;
  const lifecycles = new Map<string, SessionLifecycle>();
  const paused = new Map<string, Set<Promise<void>>>();
  /** The attached sessions whose next input carries a preface. */
  const prefaces = new Set<string>();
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
  /** Keeps the turn, its round still open, until its allowance is back; an account put in use since is tried at once. */
  function hold(id: string, resetsAt: number) {
    clearTimeout(holds.get(id)?.timer);
    const until = live.get(id)?.leavesAccount ? Date.now() : resetsAt + resetSlackMs;
    // One timer spans at most 2^31 - 1 ms; a longer wait takes several.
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
  function notifyWaiters(id: string, select: (waiter: Waiter) => boolean) {
    const list = waiters.get(id);
    if (!list?.length) return;
    const ordered = [...list].filter(select).sort((a, b) => sourceRank[a.source] - sourceRank[b.source] || a.seq - b.seq);
    for (const waiter of ordered) {
      if (!waiters.get(id)?.includes(waiter)) continue;
      try { waiter.listener(); } catch { /* a source retries on its own next wake */ }
    }
  }
  function notifyAvailable(id: string) {
    if (holds.get(id)?.due) return goOn(id);
    if (rounds.has(id) || live.get(id)?.openingAvailable() === false || paused.has(id)) return;
    notifyWaiters(id, () => true);
  }
  /** Reserved lifecycle requests may wait on a paused session; ordinary admission stays paused. */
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
  function admissionFailure(result: Extract<AdmitResult, { outcome: 'refused' }>): PfError {
    const status = result.status ?? 409;
    return refused(status, result.detail ?? result.reason, status >= 500 ? undefined : { accepted: false, reason: result.reason });
  }
  function admissionDeferredFailure(result: Extract<AdmitResult, { outcome: 'deferred' }>): PfError {
    return refused(409, result.detail ?? result.reason, { accepted: false, reason: result.reason });
  }
  function admissionDetail(error: unknown): { reason: string; detail: string; status: number } {
    if (error instanceof PfError) {
      let reason: string | undefined;
      try {
        const parsed = error.extra ? JSON.parse(error.extra.text) as Record<string, unknown> : undefined;
        if (typeof parsed?.reason === 'string') reason = parsed.reason;
      } catch { /* no structured reason */ }
      return { reason: reason ?? 'refused', detail: error.detail, status: error.httpStatus };
    }
    return { reason: 'refused', detail: error instanceof Error ? error.message : String(error), status: 500 };
  }
  function session(id: string) {
    const item = store.sessions.get(id);
    if (!item) throw new PfError('', 'Session not found.');
    return item;
  }
  function active(id: string) {
    const host = live.get(id);
    if (!host) throw new PfError('', 'Session is not running.');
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
  function hostFor(item: Session, profile: EnvPolicy = { kind: 'interactive' }): SessionHost {
    const { id, butler } = item;
    if ((item.dispatch ?? 'interactive') !== profile.kind) throw new PfError('', 'Session profile required.');
    const current = live.get(id);
    if (current) return current;
    if (item.kind === 'butler' || item.butler) {
      if (profile.kind !== 'interactive' || !profile.env?.PF_BUTLER_TOKEN) {
        throw refused(409, '管家会话只能由主机启动。', { accepted: false });
      }
      if (item.archived) throw refused(409, '管家会话已归档。', { accepted: false });
      const key = item.butler;
      const latest = key ? [...store.sessions.values()]
        .filter(row => row.kind === 'butler' && !row.archived && row.butler?.cell === key.cell &&
          row.butler?.project === key.project && row.butler?.wi === key.wi)
        .sort((a, b) => b.butler!.generation - a.butler!.generation)[0] : undefined;
      if (latest && latest.id !== item.id) throw refused(409, '管家会话已退役。', { accepted: false });
    }
    const resolved = harnessRegistry.resolve(item.harness, item.dispatch ? 'step' : butler ? 'butler' : 'interactive');
    if (!resolved.ok) throw new PfError('', resolved.refusal);
    const adapter = resolved.adapter;
    let exitCause: string | undefined;
    const driver: Adapter = { ...adapter, async start(input) {
      if (profile.kind === 'interactive') return adapter.start({ ...input, env: butler ? {
        ...profile.env, PF_ACTOR: 'butler', PF_PROFILE: butler.cell, PF_BUTLER_PROJECT: butler.project,
        PF_BUTLER_WI: butler.wi, PF_SESSION_ID: id,
      } : profile.env });
      const env: Record<string, string> = { ...profile.env, NODE_COMPILE_CACHE: nodeCompileCacheDir(options.state) };
      if (env.PF_STEP) env.PF_COMMIT_TRAILER = commitTrailer(item.requested?.model?.id ?? '', item.harness);
      if (profile.capsuleDir) {
        const tmp = stepTMPDir(profile.capsuleDir);
        await mkdir(tmp, { recursive: true });
        env.TMPDIR = await linkStepTMP(profile.capsuleDir) ? stepTMPLink(profile.capsuleDir) : tmp;
      }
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
            Number(env.PF_TOOL_WINDOW_MS) || 0, false)); // A host limit is not a lane override of the default.
          break;
        case 'antigravity': break;
        default: {
          const unhandled: never = item.harness;
          throw new PfError('', `Unsupported harness: ${String(unhandled)}`);
        }
      }
      return adapter.start({ ...input, dispatch: { ...profile, env }, onRecord: line => watches.get(id)?.feed(line),
        onEvent(event) {
          // A failed provider call can have no content blocks for history to keep.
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
    const topic = `session/${id}` as const;
    let error: string | undefined, resetsAt: number | undefined;
    function finish(event: Record<string, unknown>, cause?: string) {
      const ready = (event as Record<symbol, unknown>)[usageReadyMark];
      const usage = ready instanceof Promise ? ready as Promise<void> : undefined;
      const current = rounds.get(id);
      const native = spontaneous.has(id);
      const pending = waiting.get(id);
      if (!current && !native && pending && cause === undefined && !error) return;
      if (error && resetsAt && (current || native) && (watches.has(id) || butler)) {
        error = undefined;
        spontaneous.delete(id);
        hold(id, resetsAt);
        return;
      }
      // Only a turn the harness began by itself ends while one is held: answered, so there is allowance again.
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
      const settledRound = current ? settleRound(id, error ?? cause, usage, !hadWatch) : false;
      error = undefined;
      waiting.delete(id);
      spontaneous.delete(id);
      if (hadWatch) {
        clearWake(id);
        clearWatch(id);
        options.publish?.(topic, 'step.ended', { ...event, id, cause: cause ?? 'ended_without_result' });
      }
      if (hadWatch || !settledRound) notifyAvailable(id);
    }
    const host = new SessionHost(store, item, driver, root, options.onKilled, task => {
      options.onBackground?.(item, task);
      if (task.status === 'running' || live.get(id) !== host) return;
      if (host.status().running) backgroundEndedDuringRound.add(id);
      delayReconsider(id);
    }, undefined, event => {
      if (live.get(id) !== host) return;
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
    }, () => { notifyLifecycle(id); notifyAvailable(id); }, boundary, () => notifySteer(id));
    live.set(id, host);
    host.watchExit(() => {
      if (live.get(id) !== host) return;
      // Page watchers and exit diagnostics belong to the host, not one runtime.
      if (item.dispatch || butler) live.delete(id);
      finish({}, exitCause ?? 'exit_other');
    });
    return host;
  }
  async function resume(principal: Principal, { id, profile, lifecycle }: Ref & { profile?: EnvPolicy; lifecycle?: SessionLifecycle }, signal?: AbortSignal) {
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
    const staged = store.stage(input.harness, input.cwd, { requested: input.requested, access: dispatch ? undefined : input.access }, kind, dispatch);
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
  /** Rechecks a waiting step after a background task ends or another member's state changes. */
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
      options.publish?.(`session/${id}`, 'step.ended', { ...entry.event, id, cause: 'ended_without_result' });
    }
    notifyAvailable(id);
  }
  /** A woken step became the formal dispatch: update its live watch limits in place. */
  function promote(id: string): void {
    const item = store.sessions.get(id);
    const watch = watches.get(id);
    if (!item || item.dispatch !== 'step' || !live.has(id) || !watch) return;
    const limits = typeof options.limits === 'function' ? options.limits(id) : options.limits;
    watch.updateLimits(limits ?? {});
  }
  /**
   * The single opening point for every source. The local slot is reserved synchronously before any external I/O;
   * an explicit interjection into a running turn stays immediate. Pending requests belong to their sources, which
   * ask again through onAvailable; the priority order applies only among requests ready at the same opening.
   */
  function admit(input: Delivery): AdmitResult | Promise<AdmitResult> {
    return admitWith(input, false);
  }
  function admitWith(input: Delivery, internal: boolean): AdmitResult | Promise<AdmitResult> {
    const item = store.sessions.get(input.id);
    if (!item) return { outcome: 'refused', reason: 'session-not-found', detail: 'Session not found.', status: 404 };
    const host = live.get(input.id);
    if (!host) return { outcome: 'refused', reason: 'not-running', detail: 'Session is not running.', status: 409 };
    const source = input.source ?? 'user';
    if (!internal && paused.has(input.id)) {
      return { outcome: 'deferred', reason: 'lifecycle', detail: '管家换代中，暂不受理普通输入。' };
    }
    if (source !== 'user' && holds.has(input.id) && !holds.get(input.id)!.due) {
      return { outcome: 'deferred', reason: 'session-busy', detail: '在等订阅额度，恢复后再送。' };
    }
    const userInterjection = input.mode !== undefined && (input.source === undefined || input.source === 'user' ||
      (input.source === 'agent' && item.dispatch === 'step'));
    if (userInterjection) {
      return host.deliver(input.text, input.mode!, input.images ?? [], input.sendId).then(() => {
        const current = rounds.get(input.id);
        const turn: Turn = current?.turn ?? { id: input.id, token: 'interjection', source, ...(input.sendId ? { sendId: input.sendId } : {}),
          done: Promise.resolve(), submitted: Promise.resolve() };
        return { outcome: 'accepted' as const, turn };
      }, error => ({ outcome: 'refused' as const, ...admissionDetail(error) }));
    }
    const lifecycle = !internal && prefaces.has(input.id) ? lifecycles.get(input.id) : undefined;
    const preface = lifecycle && (async () => {
      let prepared: SessionPreface | undefined;
      try { prepared = await lifecycle.prepare!(); } catch { /* the input goes without it */ }
      return [source === 'workflow-system' && !item.butler ? undefined : prepared?.handbooks, prepared?.handover].filter(Boolean).join('\n\n');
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
    // A held turn goes on in this one: who waits for its end waits for this one's.
    const held = takeHold(input.id), stopped = held && rounds.get(input.id);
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
      if (rounds.get(input.id) === round) settleRound(input.id, error instanceof PfError ? error.detail : error instanceof Error ? error.message : String(error));
    });
    return { outcome: 'accepted' as const, turn };
  }
  /** Waits through deferred openings for the given source, honoring abort; refused openings reject. */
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
  /** A reserved lifecycle turn: bypasses the paused ordinary admission and does not trigger another end callback. */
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
    }, onAccountInUse(harness, options.state, { bin: launch.binary, args: taskArgs(candidate), cwd, env }));
    signal.throwIfAborted();
    if (err) return refusal(err);
    return { text: result.report, tokens: result.tokens, tokenCapped: result.tokenCapped, rows: rows ?? [] };
  }

  // ---- the station's session routes (placement P17) ------------------------------------------------------------
  // The workspace registry facts and the station-only hooks arrive as options. The refusals carry the page's exact
  // shape ({ok, outcome} for the write routes, {accepted: false} for the agent commands) as PfError extras; the
  // station's route maps them to its HTTP answers.

  const workspaceRoot = () => (typeof options.workspace === 'function' ? options.workspace() : options.workspace);
  const registry = options.workspaces;
  const worktreeRoots = () => registry?.roots?.() ?? workspaceRoot();
  const removedText = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';

  /** Why a workspace cannot be deregistered now: a session of it still runs (its open terminals add the rest). */
  function busyHolds(path: string): string[] {
    const lines = [...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined).flatMap(session => {
      const host = live.get(session.id);
      const status = host?.status();
      const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
      return (status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning)
        ? [`会话「${title}」正在运行，请先停止。`] : [];
    });
    const terminals = options.busyOutside?.(path);
    return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
  }

  /** A session the owner has not marked seen since this service began has no `seenAt`: the list reports its latest
   * message time when this service first listed it, so only messages after that read as unread (nothing is written). */
  const seenSince = new Map<string, number>();

  /** Whether something holds session `id` now: a turn, an input request, a start, a fork or background work. */
  function sessionBusy(id: string): boolean {
    const host = live.get(id);
    const status = host?.status();
    return Boolean(status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning);
  }

  /** Drops a session the checks let go: its host (closing a runtime it still has), its streams and its seen mark. */
  function drop(id: string): void {
    live.get(id)?.close();
    live.delete(id);
    clearWake(id);
    lifecycles.delete(id);
    prefaces.delete(id);
    waiting.delete(id);
    paused.delete(id);
    waiters.delete(id);
    clearWatchStops(id);
    options.onEnd?.(id);
    seenSince.delete(id);
    store.remove(id);
  }

  /** The list the page reads: every row with its status flags, grouped by its workspace. */
  function rows(_principal: Principal) {
    const root = workspaceRoot();
    // Each lookup reads config.toml, and the sessions share a few directories.
    const places = new Map<string, { workspace: string | null; deleted?: string }>();
    const runningSessionIds: string[] = [];
    const awaitingSessionIds: string[] = [];
    const backgroundSessionIds: string[] = [];
    // Step sessions stay reachable through their ticket's transcript, not the sidebar.
    const sessions = [...store.sessions.values()].filter(session => !session.kind && session.dispatch !== 'step').sort((a, b) => b.createdAt - a.createdAt).map(session => {
      const status = live.get(session.id)?.status();
      if (status?.running) runningSessionIds.push(session.id);
      if (status?.awaitingInput) awaitingSessionIds.push(session.id);
      if (status?.background) backgroundSessionIds.push(session.id);
      let place = places.get(session.cwd);
      if (!place) places.set(session.cwd, place = { workspace: registry?.of(session.cwd) ?? null, deleted: registry?.deletedAt(session.cwd) });
      const { workspace, deleted } = place;
      const lastMessageAt = store.lastMessageAt(session);
      if (session.seenAt === undefined && !seenSince.has(session.id)) seenSince.set(session.id, lastMessageAt);
      return {
        id: session.id, cwd: session.cwd, harness: session.harness, createdAt: session.createdAt, modified: store.modified(session),
        name: session.title ?? session.firstMessage ?? '新会话', archived: session.archived === true,
        ...(session.public && { public: true }), lastMessageAt, messageCount: store.messageCount(session), seenAt: session.seenAt ?? seenSince.get(session.id), interrupted: status?.interrupted ?? session.inFlight,
        // Grouping follows the registry only: a registered workspace, the root itself (general), or neither; outside
        // them, a deleted workspace's name marks read-only history.
        workspace, general: session.cwd === root,
        ...(deleted && { deletedWorkspace: deleted }),
      };
    });
    return { sessions, runningSessionIds, awaitingSessionIds, backgroundSessionIds, defaultCwd: root };
  }

  /** Whether a harness can start now. */
  async function harnessAvailable(harness: Harness): Promise<boolean> {
    if (options.available) return options.available(harness);
    const adapter = options.adapters[harness];
    if (!adapter) return false;
    try { return await adapter.available(); }
    catch { return false; }
  }

  /** POST /api/agent/new (`ensure_session`): a session in the root or a registered workspace, on an available harness. */
  async function ensure(_principal: Principal, input: Record<string, unknown>) {
    if (!isHarness(input.harness)) throw refused(400, 'Expected ensure_session and a supported harness.');
    const cwd = authorizedCwd('/', input.cwd);
    if (!cwd) throw refused(403, 'Working directory must resolve inside the workstation workspace.');
    const root = workspaceRoot();
    if (cwd !== root && (!registry?.of(cwd) || registry.protectedPath(cwd))) {
      throw refused(403, '会话只能建在工作空间或主机根目录。');
    }
    if (registry?.disabledAt(cwd)) throw refused(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
    if (!await harnessAvailable(input.harness)) throw refused(503, 'Session harness is unavailable.');
    const created = store.create(input.harness, cwd, options.initialOptions?.(input.harness));
    return { success: true, sessionId: created.id, harness: created.harness, cwd };
  }

  function workflowSessionBy(id: string): Session | undefined {
    for (const item of store.sessions.values()) if (item.kind === 'workflow' && item.workflow!.id === id) return item;
  }
  function workflowInfo(item: Session) {
    return { success: true, sessionId: item.id, harness: item.harness, cwd: item.cwd };
  }
  function workflowView(item: Session): WorkflowSessionView {
    const status = live.get(item.id)?.status();
    return {
      id: item.id, workflowId: item.workflow!.id, harness: item.harness, cwd: item.cwd,
      name: item.title ?? item.firstMessage ?? '新会话', archived: item.archived === true,
      createdAt: item.createdAt, modified: store.modified(item), lastMessageAt: store.lastMessageAt(item),
      interrupted: status?.interrupted ?? item.inFlight, inFlight: item.inFlight,
    };
  }
  function refuseWorkflowHarness(harness: Harness): void {
    // Workflow sessions always lock network: off; agy refuses any permission point it cannot enforce.
    const reason = harness === 'antigravity' ? agyNetworkRefusal('off') : undefined;
    if (reason) throw refused(409, reason, { ok: false, outcome: 'refused' });
  }

  /**
   * One session per workflow copy binding, in `_drafts/<wf_id>/`; rechecks the binding after waiting for the harness so
   * a concurrent ensure or a deleted copy never opens a second session.
   */
  async function ensureWorkflowSession(principal: Principal, input: Record<string, unknown>) {
    requireWorkflowHost(principal);
    if (!isHarness(input.harness)) throw refused(400, 'Expected a supported harness.');
    refuseWorkflowHarness(input.harness);
    const key = { id: input.id };
    if (!validWorkflowKey(key)) throw refused(400, 'Invalid workflow session binding.');
    const copyDir = () => {
      const cwd = authorizedCwd('/', options.workflowCopyDir?.(key.id));
      if (!cwd) throw refused(409, '工作流副本已不存在，会话未创建。', { ok: false, outcome: 'refused' });
      return cwd;
    };
    copyDir();
    const existing = workflowSessionBy(key.id);
    if (existing) {
      refuseWorkflowHarness(existing.harness);
      if (existing.archived) throw refused(409, '工作流会话已归档，不能继续使用。', { ok: false, outcome: 'refused' });
      return workflowInfo(existing);
    }
    if (!await harnessAvailable(input.harness)) throw refused(503, 'Session harness is unavailable.');
    const cwd = copyDir();
    const again = workflowSessionBy(key.id);
    if (again) {
      refuseWorkflowHarness(again.harness);
      if (again.archived) throw refused(409, '工作流会话已归档，不能继续使用。', { ok: false, outcome: 'refused' });
      return workflowInfo(again);
    }
    const created = store.create(input.harness, cwd, options.initialOptions?.(input.harness),
      { kind: 'workflow', workflow: key });
    return workflowInfo(created);
  }

  /** Session views for the hidden workflow list; archived rows stay out unless asked for. */
  function workflowSessions(principal: Principal, input: Record<string, unknown> = {}): WorkflowSessionView[] {
    requireWorkflowHost(principal);
    const id = typeof input.id === 'string' && input.id ? input.id : undefined;
    return [...store.sessions.values()]
      .filter(item => item.kind === 'workflow' && (id === undefined || item.workflow?.id === id) && (input.includeArchived === true || !item.archived))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(workflowView);
  }

  /** The active workflow bindings, for reconciliation and the workflow service port. */
  function workflowBindings(principal: Principal) {
    requireWorkflowHost(principal);
    return [...store.sessions.values()]
      .filter(item => item.kind === 'workflow' && !item.archived)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(item => ({ id: item.workflow!.id, sessionId: item.id }));
  }

  /** Archive the session of a deleted or discarded workflow copy; a busy one refuses and a missing binding is 404. */
  async function archiveWorkflowSession(principal: Principal, input: Record<string, unknown>) {
    requireWorkflowHost(principal);
    const item = typeof input.sessionId === 'string' ? store.sessions.get(input.sessionId)
      : typeof input.id === 'string' ? workflowSessionBy(input.id) : undefined;
    if (!item || item.kind !== 'workflow') throw refused(404, 'Workflow session not found.', { ok: false, outcome: 'refused' });
    if (item.archived) return { ok: true, sessionId: item.id };
    if (sessionBusy(item.id)) throw refused(409, '会话正在运行，不能归档。', { ok: false, outcome: 'refused' });
    if (live.has(item.id)) await close(item.id);
    const current = store.sessions.get(item.id);
    if (!current) throw refused(404, 'Workflow session not found.', { ok: false, outcome: 'refused' });
    if (sessionBusy(current.id)) throw refused(409, '会话正在运行，不能归档。', { ok: false, outcome: 'refused' });
    if (!current.archived) store.update(current, { archived: true });
    return { ok: true, sessionId: current.id };
  }

  /** DELETE /api/sessions/<id>: removes a session nobody used — no message, no history, nothing running. Its
   * directory stays, and so does a terminal running there. */
  function removeUnused(_principal: Principal, { id }: Ref) {
    const item = store.sessions.get(id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const host = live.get(id);
    const status = host?.status();
    if (status?.running || status?.awaitingInput || host?.held) {
      throw refused(409, '会话正在运行，不能删除。', { ok: false, outcome: 'refused' });
    }
    if (!store.unused(item)) throw refused(409, '会话已有消息，不能删除。', { ok: false, outcome: 'refused' });
    drop(id);
    return { ok: true, sessionId: id };
  }

  /** PATCH /api/sessions/<id>, with exactly one of: `{name}` renames it, `{archived}` archives or restores it (an
   * archive stops what it runs first, as a delete does; a restore starts nothing), `{public}` lists it in the teammates' agent directory or not, `{seenAt}` records the latest message time the owner has seen (it only moves
   * forward and never past now). */
  async function patch(_principal: Principal, input: Record<string, unknown> & Ref) {
    const keys = Object.keys(input).filter(key => key !== 'id');
    if (keys.length !== 1 || !['name', 'archived', 'public', 'seenAt'].includes(keys[0]!)) {
      throw refused(400, '请只修改会话名称、归档状态、是否公开或已读位置中的一项。', { ok: false, outcome: 'refused' });
    }
    const item = store.sessions.get(input.id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const key = keys[0]!;
    if (key === 'name') {
      if (typeof input.name !== 'string') throw refused(400, '会话名称无效。', { ok: false, outcome: 'refused' });
      const name = input.name.trim();
      if (name && !validTitle(name)) throw refused(400, `会话名称须为一行文字，最多 ${maxSessionTitle} 个字符。`, { ok: false, outcome: 'refused' });
      if ((name || undefined) !== item.title) store.update(item, { title: name || undefined });
    } else if (key === 'archived') {
      if (typeof input.archived !== 'boolean') throw refused(400, '归档状态无效。', { ok: false, outcome: 'refused' });
      if (!input.archived && item.archived === true && item.kind === 'workflow' && !existsSync(item.cwd)) {
        throw refused(409, '工作流已删除，归档会话不能恢复。', { ok: false, outcome: 'refused' });
      }
      if (input.archived && !item.archived) {
        // Marked first: what waits for the session's turn to end (a letter, a draft) finds it archived, not free.
        store.update(item, { archived: true });
        try { await live.get(item.id)?.stopFor('归档'); }
        catch (error) { store.update(item, { archived: undefined }); throw error; }
      } else if (!input.archived && item.archived) store.update(item, { archived: undefined });
    } else if (key === 'public') {
      if (typeof input.public !== 'boolean') throw refused(400, '公开状态无效。', { ok: false, outcome: 'refused' });
      if (input.public && (item.kind || item.dispatch)) throw refused(409, '只有普通会话能公开给队友。', { ok: false, outcome: 'refused' });
      if (input.public !== (item.public === true)) store.update(item, { public: input.public || undefined });
    } else {
      const at = input.seenAt;
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) throw refused(400, '已读位置无效。', { ok: false, outcome: 'refused' });
      const seenAt = Math.min(at, Date.now());
      if (seenAt > (item.seenAt ?? 0)) store.update(item, { seenAt });
    }
    return { ok: true, sessionId: item.id, name: item.title ?? item.firstMessage ?? '新会话', archived: item.archived === true,
      ...(item.public && { public: true }), ...(item.seenAt !== undefined && { seenAt: item.seenAt }) };
  }

  /** POST /api/sessions/<id>/delete: deletes a session for good — its `sessions/<uuid>/` directory (metadata, history
   * projection and the runtime directory holding Pi's own session JSONL), for a Claude session Claude Code's own
   * transcript, for a Pi session what the Bundle's extensions kept of its background work. The working directory is
   * not touched. A runtime still there, running or idle, is stopped first and awaited (SessionHost.stopFor,
   * at most 10 s); after that the checks and the removal run without awaiting, so a prompt that started meanwhile
   * refuses the delete. */
  async function erase(_principal: Principal, { id, removeWorktrees }: Ref & { removeWorktrees: boolean }) {
    const item = store.sessions.get(id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    await live.get(id)?.stopFor('删除');
    // Before anything of the session goes: its agent records are what makes a worktree trusted for removal.
    if (removeWorktrees && item.harness === 'pi') {
      const roots = worktreeRoots();
      for (const { agentId } of await piSessionWorktrees(id, roots)) {
        try { await removePiSubagentWorktree(id, agentId, roots); }
        catch (error) {
          if (error instanceof PfError) throw refused(409, `会话未删除：${error.detail}`, { ok: false, outcome: 'refused' });
          throw error;
        }
      }
    }
    const transcript = item.harness === 'claude' ? (await claudeTranscript(id, claudeConfigDir()).catch(() => undefined))?.path : undefined;
    if (store.sessions.get(id) !== item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    if (sessionBusy(id)) throw refused(409, '会话又开始运行，未删除，请重试。', { ok: false, outcome: 'refused' });
    if (transcript) {
      try { unlinkSync(transcript); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refused(500, '无法删除 Claude Code 的会话文件，会话未删除。', { ok: false, outcome: 'refused' });
      }
    }
    drop(id);
    // The session is gone either way; background work left behind is only disk space.
    if (item.harness === 'pi') await removePiBackground(id).catch(() => undefined);
    return { ok: true, sessionId: id };
  }

  /** The background task routes: `body` is read only where the branch reads one, after its checks passed. */
  async function background(_principal: Principal, call: {
    session: Session; task: string; part: string; method: string; tail?: string; maxBytes?: string; before?: string;
    body?: () => Promise<unknown>; verify(): void;
  }) {
    const { session, task: taskId, part, method, verify, body } = call;
    const { id } = session;
    requireWorkflowHostSession(_principal, session);
    if (session.harness === 'claude' && (part === 'output' || part === 'transcript' || part === 'stop' || part === 'detach')) {
      if (part === 'detach') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个子 Agent。');
        await hostFor(session).detachAgent(taskId);
        return { ok: true };
      }
      if (part === 'stop') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
        await hostFor(session).stopBackground(taskId);
        return { ok: true };
      }
      if (method !== 'GET') throw refused(405, 'Method not allowed.');
      const tail = call.tail;
      if (tail !== undefined && (!/^\d{1,4}$/.test(tail) || Number(tail) > piTranscriptRows)) throw refused(400, 'Invalid tail.');
      verify();
      // A task id goes to Claude only as one of its own ids are written.
      if (part === 'output' && !backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
      // Claude serves only the tail of a command's output: `before` and `maxBytes` are taken and answered with it.
      return part === 'output' ? await (live.get(id) ?? hostFor(session)).backgroundOutput(taskId)
        : await claudeBackgroundTranscript(id, taskId, Number(tail) || undefined);
    }
    if (session.harness !== 'pi' || part === 'detach') throw refused(404, 'Session not found.');
    if (part === 'worktree') {
      if (method !== 'GET' && method !== 'POST') throw refused(405, 'Method not allowed.');
      if (method === 'GET') {
        const view = await piSubagentWorktree(id, taskId, worktreeRoots());
        verify();
        return view;
      }
      verify();
      const input = await body?.() as Record<string, unknown> | undefined;
      if (input?.action !== 'remove' || Object.keys(input ?? {}).length !== 1) {
        throw refused(400, 'Expected {"action": "remove"}.', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await removePiSubagentWorktree(id, taskId, worktreeRoots()) };
    }
    if (part === 'steer') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const message = steerMessage(await body?.() as Record<string, unknown>);
      const task = live.get(id)?.runningBackground(taskId);
      if (task?.kind !== 'agent' || task.steerable !== true) {
        throw refused(409, '子 Agent 已经结束或不接受插话。', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await steerPiSubagent(id, taskId, message) };
    }
    if (part === 'stop') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const task = live.get(id)?.runningBackground(taskId);
      if (task?.kind !== 'bash' && task?.kind !== 'agent') {
        throw refused(409, '任务已经结束，无需停止。', { ok: false, outcome: 'refused' });
      }
      await stopPiBackground(id, taskId, task.kind);
      return { ok: true };
    }
    if (method !== 'GET') throw refused(405, 'Method not allowed.');
    const count = (name: 'maxBytes' | 'before' | 'tail', max: number) => {
      const value = call[name];
      const number = value === undefined ? undefined : Number(value);
      if (number !== undefined && (!/^\d{1,12}$/.test(value!) || number > max)) throw refused(400, `Invalid ${name}.`);
      return number;
    };
    const result = part === 'output'
      ? await piBackgroundOutput(id, taskId, count('maxBytes', piOutputLimit) || piOutputLimit, count('before', Number.MAX_SAFE_INTEGER))
      : await piBackgroundTranscript(id, taskId, count('tail', piTranscriptRows) || piTranscriptRows);
    verify();
    return result;
  }

  /** GET /api/sessions/<id>/worktrees: a Pi session's kept sub-agent worktrees. */
  async function worktrees(_principal: Principal, { session }: { session: Session }, verify: () => void) {
    requireWorkflowHostSession(_principal, session);
    const rows = session.harness === 'pi' ? await piSessionWorktrees(session.id, worktreeRoots()) : [];
    verify();
    return { worktrees: rows };
  }

  /** POST /api/agent/<id>: the session commands (the 「/」 palette, options, fork, prompt, resume, abort, a
   * step's UI request). `verify` is the login recheck, `admitWrite` the maintenance gate. */
  async function command(_principal: Principal, call: {
    session: Session; input: Record<string, unknown> & { type?: unknown }; images: readonly ImageAttachment[];
    sendId?: string; verify(): void; admitWrite(): void;
  }) {
    const { session, input, images, sendId, verify, admitWrite } = call;
    requireWorkflowHostSession(_principal, session);
    const host = hostFor(session);
    if (input.type === 'get_harness_options') {
      return await host.harnessOptions(input.catalog === true, verify);
    }
    if (registry?.deletedAt(session.cwd)) throw refused(409, removedText, { accepted: false });
    admitWrite();
    switch (input.type) {
      // The composer's 「/」 palette; a Pi session's own Pi answers, so it may start here as 恢复 starts it.
      case 'get_commands':
        if (Object.keys(input).length !== 1) throw refused(400, 'get_commands takes no other field.', { accepted: false });
        return { ...await host.commands(verify) };
      case 'set_harness_options':
        return await host.configureHarness(input.change, verify);
      case 'fork': {
        if (session.kind === 'workflow') throw refused(400, '工作流会话不能分叉。', { accepted: false });
        const facts = harnessFact(session.harness);
        if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support fork.`, { accepted: false });
        const { entryId } = input;
        if (!validId(entryId)) throw refused(400, 'Invalid fork point.', { accepted: false });
        const pending = host.fork(forkVerify => forkSession(store, session, entryId as string, () => {
          verify();
          forkVerify();
        }));
        options.onFork?.(pending);
        const child = await pending;
        return { success: true, sessionId: child.id, harness: child.harness, cwd: child.cwd };
      }
      case 'prompt': {
        const message = input.message;
        // The page's request ID names the message it echoes (host.ts stamp); the route has checked it.
        if (typeof message !== 'string' || message.length > 100_000 || message.includes('\0') ||
            (!message.trim() && !images.length)) {
          throw refused(400, 'Prompt is empty or invalid.', { accepted: false });
        }
        if (input.editOf !== undefined) {
          const facts = harnessFact(session.harness);
          if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support message edit.`, { accepted: false });
          if (!validId(input.editOf) || input.streamingBehavior !== undefined) throw refused(400, 'Invalid message to edit from.', { accepted: false });
          const rowId = input.editOf;
          await host.edit(message, images, rowId, () => rewindSession(store, session, rowId), verify, sendId);
        } else if (input.streamingBehavior === undefined) {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}), source: 'user' });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}),
            source: 'user', mode: input.streamingBehavior });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else throw refused(400, 'Invalid prompt delivery mode.', { accepted: false });
        return { success: true };
      }
      case 'resume': await host.resume(); return { success: true };
      case 'abort': await host.abort(); return { success: true };
      case 'extension_ui_response':
        if (!validId(input.id)) throw refused(400, 'Invalid input request ID.');
        await host.answer(input.id as string, input);
        return { success: true };
      default: throw refused(400, 'Unsupported session command.', { accepted: false });
    }
  }

  return {
    start, stop, resume, history, turn, lifecycleTurn, admit, onAvailable, state: options.state, store, hosts: live, hostFor,
    deadlineCause: (id: string, budgetMs: number) => stopping.get(id)?.cause ?? supervisionCause(id, watches.get(id)?.deadlineCause(budgetMs)),
    progress: (id: string) => watches.get(id)?.progress(),
    /** When the turn a used-up allowance stopped goes on by itself. */
    quotaUntil: (id: string) => holds.get(id)?.until,
    /** How long the step has waited for its allowance in all. */
    heldMs: (id: string) => watches.get(id)?.heldMs() ?? 0,
    /** Another account is in use: what the last one's allowance stopped is tried on it now. */
    retryQuota: () => { for (const id of holds.keys()) reconsider(id); },
    /** Ends the turn a used-up allowance stopped as if it had answered. */
    endQuotaWait: (id: string) => { if (takeHold(id)) settleRound(id); },
    deliver: (...args: Parameters<typeof deliver>) => deliver(...args).catch(refusal),
    tasks: { run: (...args: Parameters<typeof run>) => run(...args).catch(refusal) },
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values())
      .filter(item => item.kind !== 'workflow' || _principal.kind === 'user').map(item => ({ ...item })),
    busyHolds, rows, ensure, ensureWorkflowSession, workflowSessions, workflowBindings, archiveWorkflowSession,
    busy: sessionBusy, close: (id: string, cause?: string) => close(id, cause), reconsider, promote,
    removeUnused, patch, erase, background, worktrees, command,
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
