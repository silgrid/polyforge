import { mkdir } from 'node:fs/promises';
import { cleanup, cleanupBoundMs, commitTrailer, harnessDir, linkStepTMP, stepPath, stepTMPDir, stepTMPLink } from './src/runtime/proc/index.ts';
import { claudeStepEnv } from '@polyforge/contract/host';
import { claudeBashTimeoutEnv, readClaudeSettingsEnv, claudeConfigDir, nodeCompileCacheDir,
  refreshStepAgentDir, stepAgentDir } from './src/runtime/spawn/index.ts';
import { PfError } from '@polyforge/kernel';
import { object, type BackgroundTask } from '@polyforge/contract';
import { SessionHost } from './src/host.ts';
import { SessionStore, type Harness, type Session, type SessionInitialOptions } from './src/store.ts';
import type { Adapter, ImageAttachment } from './src/adapters/types.ts';
import type { Dispatch, EnvPolicy } from './src/driver.ts';
import { watchTurn, type TurnLimits, type WatchEvent } from './src/service/watch.ts';
import { classifyExitFacts } from './src/task/classify.ts';
import { runTask, taskArgs, taskEnvironment } from './src/task/dispatch.ts';
import { recordPage } from './src/model/index.ts';

export type { Adapter, ImageAttachment, RuntimeInput, Runtime } from './src/adapters/types.ts';
export type { Harness, Session, ButlerSessionKey } from './src/store.ts';
export { SessionHost };
export { isHarness, maxSessionTitle, validId, validTitle } from './src/store.ts';
export { forkSession, rewindSession } from './src/fork.ts';
export { createHarnessInstructions, maxInstructionsRequestBytes } from './src/harness-instructions.ts';
export { createSessionDefaults } from './src/session-defaults.ts';
export { createSubagentSettings, claudeSettings } from './src/subagent-settings.ts';
export { claudeTranscript } from './src/adapters/claude-fork.ts';
export { maxClaudeLoginRequestBytes } from './src/claude-account.ts';
export { claudeBackgroundTranscript } from './src/claude-background.ts';
export { piOutputLimit, piTranscriptRows, removePiBackground } from './src/pi-background.ts';
export { steerMessage } from './src/pi-steer.ts';
export { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from './src/pi-worktree.ts';
export { linkSessionSkills, skillIssue } from './src/session-skills.ts';
export { polyforgeDataRoot } from './src/pi-extensions/common.ts';
export type { Dispatch } from './src/driver.ts';
export type { StepAccess, Access } from './src/access/index.ts';
export { createPiAdapter } from './src/adapters/pi.ts';
export { createClaudeAdapter } from './src/adapters/claude.ts';
export { ClaudeAccount } from './src/claude-account.ts';
export { createHarnesses, savedRegistry, minimumHarnessVersions } from './src/harnesses.ts';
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
export { stepEnv, stepPath, type HubTarget, type StepEnv } from './src/runtime/proc/stepenv.ts';
export { journalBytes, journalEvents } from './src/host.ts';
export { SessionStore } from './src/store.ts';
export { allowAll, presets, sameAccess, normalize as normalizeAccess, compilePiSession } from './src/access/index.ts';
export { createPiExtensions } from './src/pi-extensions.ts';
export { reasons as policyReasons } from './src/pi-extensions/policy/policy.ts';
export type { PiExtensionStatus } from './src/pi-extensions.ts';
export { listPiForkAnchors, rewindPiSession } from './src/adapters/pi-fork.ts';
export { claudeRewindPoint, listClaudeForkEntries } from './src/adapters/claude-fork.ts';
export { SESSION_RULES } from './src/adapters/session-rules.ts';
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
  adapters: Record<Harness, Adapter>;
  stepAdapters?: Partial<Record<Harness, Adapter>>;
  limits?: TurnLimits | ((id: string) => TurnLimits);
  workspaceFor?(session: Session): string;
  onKilled?(): void;
  onBackground?(session: Session, task: BackgroundTask): void;
  publish?(topic: `session/${string}`, kind: 'session.row' | WatchEvent, data: Record<string, unknown>): void;
};

type Principal = { readonly kind: string };
type Ref = { id: string };
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy; butler?: Session['butler'] } & SessionInitialOptions;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string };

export type Task = Pick<Start, 'harness' | 'cwd' | 'requested'> & Pick<Dispatch, 'env' | 'secrets'> & { text: string; maxTokens?: number };

function refusal(error: unknown): never {
  if (error instanceof PfError || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw new PfError('', error instanceof Error ? error.message : String(error));
}

function settled(event: Record<string, unknown>) {
  return event.type === 'prompt_done' || event.type === 'agent_settled';
}

export async function cleanupDispatch(wiID: string, env: Dispatch['env']) {
  const { PF_DAEMON_ID: daemonID, PF_STEP_TOKEN: stepToken } = env;
  if (!wiID || !daemonID || !stepToken) return;
  const { err } = await cleanup({ wiID, daemonID, stepToken }, cleanupBoundMs);
  if (err) throw err;
}

export function sessions(options: SessionOptions) {
  const store = new SessionStore(options.state);
  const live = new Map<string, SessionHost>();
  const stopping = new Map<string, { closed: Promise<void>; cause?: string }>();
  const watches = new Map<string, ReturnType<typeof watchTurn>>();
  const turns = new Map<string, (error?: string) => void>();
  function clearWatch(id: string) {
    watches.get(id)?.close();
    watches.delete(id);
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
    return close(id);
  }
  function close(id: string, cause?: string): Promise<void> {
    const host = live.get(id);
    if (!host) return stopping.get(id)?.closed ?? Promise.resolve();
    live.delete(id);
    clearWatch(id);
    turns.get(id)?.('Session stopped.');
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
    const adapter = (item.dispatch && options.stepAdapters?.[item.harness]) ?? options.adapters[item.harness];
    let exitCause: string | undefined;
    const driver: Adapter = { ...adapter, async start(input) {
      if (profile.kind === 'interactive') return adapter.start({ ...input, env: butler ? {
        ...profile.env, PF_ACTOR: 'butler', PF_PROFILE: butler.cell, PF_BUTLER_PROJECT: butler.project, PF_SESSION_ID: id,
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
        const binary = (await adapter.taskLaunch?.())?.binary ?? item.harness;
        env.PATH = await stepPath({ commandPath, pfDir }, binary, stationPath);
      }
      if (item.harness === 'pi') {
        env.PI_CODING_AGENT_DIR = stepAgentDir(stepAgent ?? { harnessRoot: options.state });
        if (stepAgent) await refreshStepAgentDir(stepAgent);
        else await mkdir(env.PI_CODING_AGENT_DIR, { recursive: true, mode: 0o700 });
      } else Object.assign(env, claudeStepEnv(), claudeBashTimeoutEnv(await readClaudeSettingsEnv(claudeConfigDir()),
        Number(env.PF_TOOL_WINDOW_MS) || 0, false)); // A host limit is not a lane override of the default.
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
    let error: string | undefined;
    function finish(event: Record<string, unknown>, cause?: string) {
      turns.get(id)?.(error ?? cause);
      error = undefined;
      if (watches.has(id)) {
        clearWatch(id);
        options.publish?.(topic, 'step.ended', { ...event, id, cause: cause ?? 'ended_without_result' });
      }
    }
    const host = new SessionHost(store, item, driver, root, options.onKilled, task => options.onBackground?.(item, task), undefined, event => {
      if (live.get(id) !== host) return;
      options.publish?.(topic, 'session.row', event);
      if (event.type === 'prompt_error') error = String(event.errorMessage ?? 'Prompt failed.');
      if (settled(event)) finish(event, event.interrupted ? exitCause ?? 'exit_other' : event.aborted ? 'aborted'
        : error ? classifyExitFacts({ stderrTail: '', lastErrors: [watches.get(id)?.failure() || error], turnError: true }) : undefined);
    });
    live.set(id, host);
    host.watchExit(() => {
      if (live.get(id) !== host) return;
      // Page watchers and exit diagnostics belong to the host, not one runtime.
      if (item.dispatch || butler) live.delete(id);
      finish({}, exitCause ?? 'exit_other');
    });
    return host;
  }
  async function resume(principal: Principal, { id, profile }: Ref & { profile?: EnvPolicy }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const item = session(id);
    if (stopping.has(id)) await stopping.get(id)!.closed;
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
    try { return await resume(principal, { id: staged.id, profile: input.profile }, signal); }
    catch (error) { store.remove(staged.id); throw error; }
  }
  async function deliver(_principal: Principal, input: Delivery, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const host = active(input.id);
    const item = session(input.id);
    if (host.status().running) return host.deliver(input.text, input.mode ?? (item.harness === 'pi' ? 'followUp' : 'steer'), input.images ?? [], input.sendId);
    // An adapter may settle synchronously, before its prompt acknowledgement resolves.
    if (item.dispatch === 'step') {
      const { id } = item;
      const limits = typeof options.limits === 'function' ? options.limits(id) : options.limits;
      watches.set(id, watchTurn(item.harness, limits ?? {}, (event, cause) => {
        if (event === 'step.ended') {
          cause = supervisionCause(id, cause);
          turns.get(id)?.(cause);
          void close(id, cause);
        }
        options.publish?.(`session/${id}`, event, { id, cause });
      }));
    }
    try {
      // A replayed message can start the turn. Its continuation must not race prompt admission.
      await host.prompt(input.text, input.images, undefined, input.sendId);
    } catch (error) {
      clearWatch(item.id);
      throw error;
    }
  }
  async function turn(principal: Principal, input: Delivery, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { id } = input;
    if (turns.has(id) || active(id).status().running) throw new PfError('', 'Session busy.');
    const done = Promise.withResolvers<void>();
    const cancel = () => stop(principal, input);
    signal?.addEventListener('abort', cancel, { once: true });
    turns.set(id, error => {
      if (error) done.reject(new PfError('', error));
      else done.resolve();
    });
    try { await Promise.all([deliver(principal, input, signal), done.promise]); }
    catch (error) { return refusal(error); }
    finally {
      signal?.removeEventListener('abort', cancel);
      turns.delete(id);
    }
  }
  function history(_principal: Principal, { id, tail = 100, before }: Ref & { tail?: number; before?: string }) {
    session(id);
    try { return recordPage(store.history(id, tail, before)); }
    catch (error) { return refusal(error); }
  }
  async function run(_principal: Principal, input: Task, signal = new AbortController().signal) {
    const { harness, cwd, requested, text, maxTokens = 0 } = input;
    signal.throwIfAborted();
    const launch = await options.adapters[harness].taskLaunch?.();
    if (!launch?.binary) throw new PfError('', 'Task harness unavailable.');
    const model = requested?.model;
    const candidate = { harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id ?? '', effort: requested?.effort ?? '' };
    const env = taskEnvironment(candidate, process.env, input.env, input.secrets, launch.variables);
    signal.throwIfAborted();
    const { result, err, rows } = await runTask(signal, {
      candidate, prompt: text, maxTokens, taskID: env.PF_TASK_ID ?? '', limits: {},
    }, { bin: launch.binary, args: taskArgs(candidate), cwd, env });
    signal.throwIfAborted();
    if (err) return refusal(err);
    return { text: result.report, tokens: result.tokens, tokenCapped: result.tokenCapped, rows: rows ?? [] };
  }
  return {
    start, stop, resume, history, turn, store, hosts: live, hostFor,
    deadlineCause: (id: string, budgetMs: number) => stopping.get(id)?.cause ?? supervisionCause(id, watches.get(id)?.deadlineCause(budgetMs)),
    progress: (id: string) => watches.get(id)?.progress(),
    deliver: (...args: Parameters<typeof deliver>) => deliver(...args).catch(refusal),
    tasks: { run: (...args: Parameters<typeof run>) => run(...args).catch(refusal) },
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values(), item => ({ ...item })),
    contextUsage: (_principal: Principal, { id }: Ref) => session(id).contextUsage,
    subscribe: (_principal: Principal, { id }: Ref, listener: (event: Record<string, unknown>) => void) => active(id).subscribe(listener),
    probe: (_principal: Principal, { harness }: { harness: Harness }) => options.adapters[harness].available().catch(refusal),
  };
}
export type Sessions = ReturnType<typeof sessions>;
