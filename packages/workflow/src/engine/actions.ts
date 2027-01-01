import { actionOf, scriptOf, stepUsesSession, type LaneActionMeta } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { errorText, PfError } from '@polyforge/kernel';
import { scriptEnd, type Run, type ToolDone } from '../model/run.ts';
import type { Guard } from './guard.ts';
import type { scripts } from './script.ts';
import { laneHeader } from './snapshot.ts';

export type ActionStartInput = {
  params: Record<string, string>;
  context?: string;
  script?: string;
};

export type ActionBeforeContext<Input = unknown> = {
  run: Run;
  step: string;
  input: Input;
  signal?: AbortSignal;
  recordFailure(error: unknown): Promise<never>;
};

export type ActionRunContext<Input = unknown, Prepared = unknown> = {
  run: Run;
  step: string;
  input: Input;
  stopped: string[];
  prepared: Prepared;
  signal?: AbortSignal;
};

export type BackgroundRunContext<Input = ActionStartInput> = Omit<ActionRunContext<Input, undefined>, 'prepared'>;

export type BackgroundAction<Input = ActionStartInput, Output = unknown> = Omit<LaneActionMeta, 'mode'> & {
  mode: 'background';
  holdsHost?(run: Run): boolean;
  eventData?(change: ToolDone): Record<string, unknown> | undefined;
  run(ctx: BackgroundRunContext<Input>): Promise<Output>;
  stop?(runId: string): Promise<void>;
  leave?(runId: string): Promise<void>;
  settle?(run: Run): Promise<ToolDone | undefined>;
};

export type InlineAction<Input = unknown, Output = unknown, Prepared = unknown> = Omit<LaneActionMeta, 'mode'> & {
  mode: 'inline';
  holdsHost?(run: Run): boolean;
  before?(ctx: ActionBeforeContext<Input>): Promise<Prepared>;
  run(ctx: ActionRunContext<Input, Prepared>): Promise<Output>;
  settle?(run: Run): Promise<ToolDone | undefined>;
};

export type Action<Input = any, Output = any, Prepared = any> =
  | BackgroundAction<Input, Output>
  | InlineAction<Input, Output, Prepared>;

export type ActionMap = Readonly<Record<string, Action<any, any, any>>>;

type BackgroundStart = (input: {
  run: Run;
  step: string;
  args: ActionStartInput;
  still: () => void;
  signal?: AbortSignal;
}) => Promise<{ step: string; round: number }>;

export type BoundBackgroundAction = Omit<BackgroundAction<any, any>, 'run'> & {
  start: BackgroundStart;
};

export type RegisteredAction = BoundBackgroundAction | InlineAction<any, any, any> | LaneActionMeta;
export type RegisteredActionMap = Readonly<Record<string, RegisteredAction>>;

function isBoundBackground(action: RegisteredAction | undefined): action is BoundBackgroundAction {
  return Boolean(action && action.mode === 'background' && 'start' in action && typeof action.start === 'function');
}

function isInlineAction(action: RegisteredAction | undefined): action is InlineAction<any, any, any> {
  return Boolean(action && action.mode === 'inline' && 'run' in action && typeof action.run === 'function');
}

export class ActionRegistry {
  readonly #items = new Map<string, RegisteredAction>();
  #meta?: Readonly<Record<string, LaneActionMeta>>;

  constructor(initial?: RegisteredActionMap) {
    this.#items.set('script', { label: '脚本', mode: 'background' });
    if (initial) for (const [name, action] of Object.entries(initial)) this.#items.set(name, action);
  }
  set(name: string, action: RegisteredAction) {
    this.#items.set(name, action);
    this.#meta = undefined;
  }
  get(name: string): RegisteredAction | undefined { return this.#items.get(name); }
  all(): RegisteredActionMap { return Object.fromEntries(this.#items); }
  meta(): Readonly<Record<string, LaneActionMeta>> { return this.#meta ??= Object.fromEntries(this.#items); }
  alone({ tool }: Run): boolean { return Boolean(tool && this.#items.get(tool)?.alone); }
  holdsHost(run: Run): boolean {
    const action = run.tool ? this.#items.get(run.tool) : undefined;
    if (!action) return false;
    const holds = isBoundBackground(action) || isInlineAction(action) ? action.holdsHost?.(run) : false;
    return Boolean(action.alone || holds);
  }
  eventData(change: ToolDone): Record<string, unknown> | undefined {
    const action = this.#items.get(change.tool);
    if (!action || action.mode !== 'background') return undefined;
    const extra = isBoundBackground(action) ? action.eventData?.(change) : undefined;
    return { tool: change.tool, ...extra };
  }
  canStop(tool: string): boolean {
    const action = this.#items.get(tool);
    return Boolean(isBoundBackground(action) && action.stop);
  }
  wakes(tool: string): boolean { return this.#items.get(tool)?.mode === 'background'; }
  async stop(runId: string): Promise<void> {
    for (const action of this.#items.values()) {
      if (isBoundBackground(action)) await action.stop?.(runId);
    }
  }
  async leave(runId: string): Promise<void> {
    for (const action of this.#items.values()) {
      if (isBoundBackground(action)) await action.leave?.(runId);
    }
  }
}

export type ActionRunnerHost = {
  guard: Guard;
  withSteps<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  notSkipped(run: Run, step: string): void;
  log?(line: string): void;
};

export function scriptAction(script: ReturnType<typeof scripts>): BoundBackgroundAction {
  return {
    label: '脚本',
    mode: 'background',
    holdsHost: run => run.lane.header.steps.find(({ id }) => id === run.step)?.interrupt === 'never',
    eventData(change) {
      const end = scriptEnd(change);
      if (!end) return undefined;
      return {
        result: end.status,
        ...(!change.cause && { reason: end.text.split('\n', 1)[0]!.slice(0, 200) }),
      };
    },
    start({ run, step, args, still, signal }) {
      return script.start(run, step, args.script!, { context: args.context }, still, signal);
    },
    stop: script.stop,
    leave: script.leave,
    settle: script.settle,
  };
}

type BackgroundJob = {
  controller: AbortController;
  cut?: 'stopped';
  left?: true;
  gone: PromiseWithResolvers<void>;
  ended: PromiseWithResolvers<void>;
};

function liveWoken(guard: Guard, runId: string): string[] {
  return Object.entries(guard.members(runId).woken)
    .filter(([, woken]) => woken.live)
    .map(([step]) => step);
}

export function bindAction(name: string, action: Action, host: ActionRunnerHost): BoundBackgroundAction | InlineAction<any, any, any> {
  if (action.mode === 'inline') return action;
  const background = action;
  const { guard, withSteps, log } = host;
  const jobs = new Map<string, BackgroundJob>();

  async function start({ run: before, step, args, still, signal }: Parameters<BackgroundStart>[0]) {
    const { wi: runId } = before;
    const job: BackgroundJob = {
      controller: new AbortController(),
      gone: Promise.withResolvers(),
      ended: Promise.withResolvers(),
    };
    let stopped: string[] = [];
    const finish = () => {
      if (jobs.get(runId) === job) jobs.delete(runId);
      job.gone.resolve();
      job.ended.resolve();
    };
    const begin = () => guard.apply(runId, { kind: 'tool.started', tool: name, step }, before, () => {
      still();
      signal?.throwIfAborted();
      if (guard.slots.snapshot().paused) throw new PfError(ERROR_CODES.ErrDaemonConflict, 'Host is paused');
      stopped = action.alone ? liveWoken(guard, runId) : [];
      jobs.set(runId, job);
    });
    let started: Run;
    try {
      started = action.alone ? await withSteps(runId, begin) : await begin();
    } catch (error) {
      const now = guard.list().find(row => row.wi === runId);
      if (jobs.get(runId) !== job || now?.tool !== name) {
        finish();
        throw error;
      }
      if (action.alone && liveWoken(guard, runId).length > 0) {
        await guard.endTool(runId, now, () => ({ kind: 'tool.done', tool: name, cause: errorText(error) })).catch(() => {});
        finish();
        throw error;
      }
      started = now;
    }
    void runJob(job, started, step, args, stopped)
      .catch(error => log?.(`action ${name} ${step}@${started.round} of ${runId}: ${errorText(error)}`))
      .finally(finish);
    return { step, round: started.round };
  }

  async function runJob(job: BackgroundJob, run: Run, step: string, args: ActionStartInput, stopped: string[]) {
    const { wi: runId } = run;
    if (job.left) {
      job.gone.resolve();
      return;
    }
    if (job.cut || job.controller.signal.aborted) {
      job.gone.resolve();
      await guard.endTool(runId, run, () => ({ kind: 'tool.done', tool: name, cause: job.cut ?? 'stopped' }));
      return;
    }
    let outcome: ToolDone;
    try {
      const result = await background.run({
        run,
        step,
        input: args,
        stopped,
        signal: job.controller.signal,
      });
      outcome = job.cut
        ? { kind: 'tool.done', tool: name, cause: job.cut }
        : { kind: 'tool.done', tool: name, ...(result !== undefined && { result }) };
    } catch (error) {
      outcome = {
        kind: 'tool.done',
        tool: name,
        cause: job.cut ?? errorText(error),
      };
    }
    job.gone.resolve();
    if (!job.left) await guard.endTool(runId, run, () => outcome);
  }

  async function stop(runId: string) {
    const job = jobs.get(runId);
    if (!job) return;
    job.cut = 'stopped';
    job.controller.abort(new Error('stopped'));
    await job.ended.promise;
  }

  async function leave(runId: string) {
    const job = jobs.get(runId);
    if (!job) return;
    job.left = true;
    job.controller.abort(new Error('station_restart'));
    await job.gone.promise;
  }

  const { run: _run, ...meta } = action;
  return {
    ...meta,
    start,
    stop: action.stop ?? stop,
    leave: action.leave ?? leave,
  };
}

export function registerRunActions(
  host: ActionRunnerHost,
  script: ReturnType<typeof scripts>,
  extra?: ActionMap,
) {
  host.guard.registerAction('script', scriptAction(script));
  for (const [name, action] of Object.entries(extra ?? {})) {
    host.guard.registerAction(name, bindAction(name, action, host));
  }
}

export function dispatchStepAction(
  guard: Guard,
  run: Run,
  step: string,
  opts: { params: Record<string, string>; explicit?: string; context?: string; still: () => void; signal?: AbortSignal },
): Promise<{ step: string; round: number }> | undefined {
  const spec = laneHeader(run.lane).steps.find(s => s.id === step);
  const path = spec && scriptOf(spec);
  if (path) {
    if (opts.explicit) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${step} 是脚本，不用模型`);
    const script = guard.action('script') as BoundBackgroundAction;
    return script.start({
      run, step, args: { params: opts.params, context: opts.context, script: path }, still: opts.still, signal: opts.signal,
    });
  }
  const name = spec && !stepUsesSession(spec, guard.actionMeta()) ? actionOf(spec) : undefined;
  const action = name ? guard.action(name) : undefined;
  if (!isBoundBackground(action)) return undefined;
  if (opts.explicit) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${step} 是动作，不用模型`);
  return action.start({ run, step, args: { params: opts.params, context: opts.context }, still: opts.still, signal: opts.signal });
}

export async function runInlineAction<Input, Output>(
  host: ActionRunnerHost,
  name: string,
  wi: string,
  input: Input,
  signal?: AbortSignal,
): Promise<Output> {
  const { guard, withSteps, notSkipped } = host;
  const action = guard.action(name);
  if (!isInlineAction(action)) throw new Error(`Unknown action: ${name}`);
  const start = guard.get(wi);
  const specs = laneHeader(start.lane).steps.filter(s => s.run === `tool:${name}`);
  const step = (specs.find(s => s.id === start.step) ?? specs[0])?.id;
  if (!step) throw new Error(`Missing tool:${name} step`);
  notSkipped(start, step);
  let stopped: string[] = [];
  const applyStart = () => {
    stopped = action.alone ? liveWoken(guard, wi) : [];
    return guard.apply(wi, { kind: 'tool.started', tool: name, step }, start);
  };
  const begin = () => action.alone ? withSteps(wi, applyStart) : applyStart();
  const fail = async (error: unknown): Promise<never> => {
    await guard.apply(wi, { kind: 'tool.done', tool: name, cause: errorText(error) });
    throw error;
  };
  const prepared = action.before
    ? await action.before({
      run: start,
      step,
      input,
      signal,
      recordFailure: async error => {
        await begin();
        return fail(error);
      },
    })
    : undefined;
  const run = await begin();
  let result: Output;
  try {
    result = await action.run({ run, step, input, stopped, prepared, signal }) as Output;
  } catch (error) {
    return fail(error);
  }
  await guard.apply(wi, { kind: 'tool.done', tool: name, result });
  return result;
}
