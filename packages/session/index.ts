import { PfError } from '@polyforge/kernel';
import { SessionHost } from './src/host.ts';
import { SessionStore, type Harness, type Session, type SessionInitialOptions } from './src/store.ts';
import type { Adapter, ImageAttachment } from './src/adapters/types.ts';
import type { Dispatch, EnvPolicy } from './src/driver.ts';
import { watchTurn, type TurnLimits, type WatchEvent } from './src/service/watch.ts';
import { runTask, taskArgs, taskEnvironment } from './src/task/dispatch.ts';
import { recordPage } from './src/model/index.ts';

export type { Adapter, ImageAttachment, RuntimeInput, Runtime } from './src/adapters/types.ts';
export type { Harness, Session, ButlerSessionKey } from './src/store.ts';
export type { SessionHost };
export type { Row, RecordPage } from './src/model/index.ts';
export type { Dispatch, EnvPolicy } from './src/driver.ts';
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
  type RunOutcome, type RunSpec,
} from './src/task/index.ts';
export { conciseRule, taskProhibitedActions } from './src/harness/index.ts';
export { stepEnv, stepPath, type HubTarget, type StepEnv } from './src/runtime/proc/stepenv.ts';
export { journalBytes, journalEvents } from './src/host.ts';
export { SessionStore } from './src/store.ts';
export { allowAll, presets, sameAccess, normalize as normalizeAccess, compilePiSession } from './src/access/index.ts';
export { createPiExtensions } from './src/pi-extensions.ts';
export { reasons as policyReasons } from './src/pi-extensions/policy/policy.ts';
export type { PiExtensionStatus } from './src/picompat/index.ts';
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
  limits?: TurnLimits;
  publish?(topic: `session/${string}`, kind: 'session.row' | 'step.ended' | WatchEvent, data: Record<string, unknown>): void;
};

type Principal = { readonly kind: string };
type Ref = { id: string };
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy } & SessionInitialOptions;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string };

export type Task = Pick<Start, 'harness' | 'cwd' | 'requested'> & Pick<Dispatch, 'env' | 'secrets'> & { text: string; maxTokens?: number };

function refusal(error: unknown): never {
  if (error instanceof PfError || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw new PfError('', error instanceof Error ? error.message : String(error));
}

function settled(event: Record<string, unknown>) {
  return event.type === 'prompt_done' || event.type === 'agent_settled';
}

export function sessions(options: SessionOptions) {
  const store = new SessionStore(options.state);
  const live = new Map<string, SessionHost>();
  const watches = new Map<string, ReturnType<typeof watchTurn>>();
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
  function stop(_principal: Principal, { id }: Ref) {
    const host = live.get(id);
    live.delete(id);
    clearWatch(id);
    host?.close();
  }
  async function resume(principal: Principal, { id, profile = { kind: 'interactive' } }: Ref & { profile?: EnvPolicy }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const item = session(id);
    if ((item.dispatch ?? 'interactive') !== profile.kind) throw new PfError('', 'Session profile required.');
    let host = live.get(id);
    if (!host) {
      const adapter = options.adapters[item.harness];
      const driver: Adapter = { ...adapter, start: input => adapter.start(profile.kind === 'interactive'
        ? { ...input, env: profile.env } : { ...input, dispatch: profile, onRecord: line => watches.get(id)?.feed(line) }) };
      host = new SessionHost(store, item, driver, item.dispatch ? item.cwd : options.workspace);
      live.set(id, host);
      host.watchExit(() => {
        clearWatch(id);
        live.delete(id);
      });
      host.subscribe(event => {
        const topic = `session/${id}` as const;
        options.publish?.(topic, 'session.row', event);
        if (item.dispatch === 'step' && settled(event)) {
          clearWatch(id);
          options.publish?.(topic, 'step.ended', { id, ...event });
        }
      }, false);
    }
    try {
      await host.resume();
      signal?.throwIfAborted();
      return { ...item };
    } catch (error) {
      if (live.get(id) === host) stop(principal, { id });
      return refusal(error);
    }
  }
  async function start(principal: Principal, input: Start, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const dispatch = input.profile?.kind === 'interactive' ? undefined : input.profile?.kind;
    const staged = store.stage(input.harness, input.cwd, { requested: input.requested, access: dispatch ? undefined : input.access }, undefined, dispatch);
    try { staged.publish(); } catch (error) { staged.discard(); throw error; }
    try { return await resume(principal, { id: staged.id, profile: input.profile }, signal); }
    catch (error) { store.remove(staged.id); throw error; }
  }
  async function deliver(_principal: Principal, input: Delivery, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const host = active(input.id);
    if (host.status().running) return host.deliver(input.text, input.mode ?? 'followUp', input.images ?? [], input.sendId);
    const item = session(input.id);
    host.prompt(input.text, input.images, undefined, input.sendId);
    if (item.dispatch === 'step' && host.status().running) {
      watches.set(item.id, watchTurn(item.harness, options.limits ?? {}, (event, cause) => {
        options.publish?.(`session/${item.id}`, event, { id: item.id, cause });
      }));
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
    start, stop, resume, history,
    deliver: (...args: Parameters<typeof deliver>) => deliver(...args).catch(refusal),
    tasks: { run: (...args: Parameters<typeof run>) => run(...args).catch(refusal) },
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values(), item => ({ ...item })),
    contextUsage: (_principal: Principal, { id }: Ref) => session(id).contextUsage,
    subscribe: (_principal: Principal, { id }: Ref, listener: (event: Record<string, unknown>) => void) => active(id).subscribe(listener),
    probe: (_principal: Principal, { harness }: { harness: Harness }) => options.adapters[harness].available().catch(refusal),
  };
}
export type Sessions = ReturnType<typeof sessions>;
