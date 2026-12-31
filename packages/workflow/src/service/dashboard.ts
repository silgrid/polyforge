import { isRunID, type FailReason, type RunState, type TaskRun, type TasksReply, type TrailRow } from '@polyforge/contract';
import { project, scriptEnd, type Decision, type LedgerEntry, type Run, type StepEnded, type StepStarted, type ToolDone, type ToolStarted } from '../model/run.ts';

export type WorkflowLedgerSource = {
  list(): readonly Run[];
  ledger(wi: string): readonly LedgerEntry[];
};

export type RunStepState = 'next' | 'now' | 'wait' | 'done' | 'failed';
export type RunStepProgress = { name: string; at?: number; end?: number; state: RunStepState };
export type RunSessionRef = { session: string; step: string; at: number; live?: true };

export type RunProgress = {
  at: number;
  end?: number;
  moved: number;
  state: TaskRun['state'];
  why?: FailReason;
  steps: RunStepProgress[];
  wait?: { what: string; at: number };
  rounds: number;
  returned: number;
  sessions: RunSessionRef[];
  trail: TrailRow[];
};

export type DescribeRunOptions = {
  reasonOf?(session: string): FailReason | undefined;
  heir?(session: string): string;
};

export type WorkflowTasksOptions = DescribeRunOptions & {
  source: WorkflowLedgerSource;
  from: number;
  to: number;
  before?: number;
  sessionOf?(wi: string): string | undefined;
};

type ReplayState = {
  stepTimes: Map<string, { at: number; end?: number }>;
  stepCounts: Map<string, number>;
  lastStepSession: Map<string, string>;
  sessionMap: Map<string, RunSessionRef>;
  trail: TrailRow[];
  openStep?: TrailRow;
  openWait?: TrailRow;
  lastSession?: string;
  lastTimedOut: boolean;
  returned: number;
};

const stoppedCauses = new Set(['stopped', 'aborted', 'host_closing', 'station_restart']);
const recentLimit = 14;

function stepOutcome(
  change: StepEnded | ToolDone,
  session: string | undefined,
  reasonOf?: (session: string) => FailReason | undefined,
): { state: RunState; why?: FailReason; timedOut: boolean } {
  if (change.kind === 'step.overtime' || (change.kind === 'tool.done' && change.cause === 'step.overtime')) {
    return { state: 'failed', why: 'timeout', timedOut: true };
  }
  if ((change.kind === 'step.ended' || change.kind === 'tool.done') && change.cause && stoppedCauses.has(change.cause)) {
    return { state: 'stopped', timedOut: false };
  }
  if (change.kind === 'step.ended') {
    const why = session ? reasonOf?.(session) : undefined;
    if (why) return { state: 'failed', why, timedOut: false };
    return { state: change.cause ? 'failed' : 'done', timedOut: false };
  }
  if (change.kind === 'tool.done' && scriptEnd(change)?.status === 'fail') {
    return { state: 'failed', timedOut: false };
  }
  return { state: 'done', timedOut: false };
}

function runStateOf(run: Run, hasWait: boolean): TaskRun['state'] {
  if (hasWait || (run.status === 'needs_owner' && !run.held)) return 'waiting';
  if (run.held) return 'stopped';
  if (run.status === 'fail') return 'failed';
  if (run.status === 'done') return 'done';
  return 'running';
}

function stepStateOf(state: TaskRun['state'], index: number, curIndex: number, ran: boolean): RunStepState {
  if (state === 'done') return ran ? 'done' : 'next';
  if (index === curIndex) {
    if (state === 'failed' || state === 'stopped') return 'failed';
    return state === 'waiting' ? 'wait' : 'now';
  }
  return index < curIndex && ran ? 'done' : 'next';
}

function buildSteps(
  run: Run,
  state: TaskRun['state'],
  stepTimes: ReadonlyMap<string, { at: number; end?: number }>,
): RunStepProgress[] {
  const defs = run.lane.header.steps;
  const curIndex = run.step ? defs.findIndex(step => step.id === run.step) : -1;
  return defs.map((step, index) => {
    const times = stepTimes.get(step.id);
    return {
      name: step.id,
      ...(times ? { at: times.at } : {}),
      ...(times?.end !== undefined ? { end: times.end } : {}),
      state: stepStateOf(state, index, curIndex, times !== undefined),
    };
  });
}

function closeWait(state: ReplayState, ts: number): void {
  if (!state.openWait) return;
  state.openWait.end = ts;
  state.openWait = undefined;
}

function applyStart(state: ReplayState, change: StepStarted | ToolStarted, ts: number, heir: (id: string) => string): void {
  const step = change.kind === 'step.started' ? change.step : (change.step ?? change.tool);
  const round = (state.stepCounts.get(step) ?? 0) + 1;
  state.stepCounts.set(step, round);
  state.lastTimedOut = false;

  const times = state.stepTimes.get(step);
  if (times) delete times.end;
  else state.stepTimes.set(step, { at: ts });

  let session: string | undefined;
  if (change.kind === 'step.started') {
    session = heir(change.session);
    state.lastStepSession.set(step, session);
    state.lastSession = session;
    if (!state.sessionMap.has(session)) state.sessionMap.set(session, { session, step, at: ts });
  }
  state.openStep = { kind: 'start', at: ts, step, round, ...(session ? { session } : {}) };
  state.trail.push(state.openStep);
}

function applyEnd(
  state: ReplayState,
  prevStep: string,
  change: StepEnded | ToolDone,
  ts: number,
  heir: (id: string) => string,
  reasonOf?: (session: string) => FailReason | undefined,
): void {
  const times = state.stepTimes.get(prevStep);
  if (times) times.end = ts;
  const session = 'session' in change ? heir(change.session) : undefined;
  const outcome = stepOutcome(change, session, reasonOf);
  state.lastTimedOut = outcome.timedOut;
  if (!state.openStep) return;
  state.openStep.end = ts;
  state.openStep.state = outcome.state;
  if (outcome.why) state.openStep.why = outcome.why;
  state.openStep = undefined;
}

function applyDecision(state: ReplayState, prev: Run | undefined, next: Run, change: Decision, ts: number): void {
  const step = prev?.step || undefined;
  const session = step ? state.lastStepSession.get(step) : undefined;

  if (change.action === 'rework' && next.status === 'active') {
    state.returned++;
    const round = step ? state.stepCounts.get(step) : undefined;
    state.trail.push({
      kind: 'returned',
      at: ts,
      text: change.why,
      ...(step ? { from: step, step } : {}),
      ...(change.target ? { to: change.target } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(session ? { session } : {}),
    });
  } else if ((change.action === 'park' && !change.held) || (change.action === 'rework' && next.status === 'needs_owner')) {
    const what = change.question ?? change.why;
    state.openWait = { kind: 'wait', at: ts, text: what, ...(step ? { step } : {}), ...(session ? { session } : {}) };
    state.trail.push(state.openWait);
  } else if (change.action === 'done' || change.action === 'fail') {
    closeWait(state, ts);
    state.trail.push({ kind: 'closed', at: ts, state: change.action === 'done' ? 'done' : 'failed', text: change.why });
  }
}

export function describeRun(run: Run, ledger: readonly LedgerEntry[], options: DescribeRunOptions = {}): RunProgress | undefined {
  if (!ledger.length) return undefined;
  const heir = options.heir ?? ((id: string) => id);
  const replay: ReplayState = {
    stepTimes: new Map(),
    stepCounts: new Map(),
    lastStepSession: new Map(),
    sessionMap: new Map(),
    trail: [],
    lastTimedOut: false,
    returned: 0,
  };

  let prev: Run | undefined;
  for (const entry of ledger) {
    const next = project(run.wi, prev, entry);
    const ts = Date.parse(entry.at);
    const { change } = entry;
    if (change.kind === 'step.started' || change.kind === 'tool.started') {
      applyStart(replay, change, ts, heir);
    } else if (change.kind === 'step.handed_off' || change.kind === 'step.ended' || change.kind === 'step.overtime' || change.kind === 'tool.done') {
      applyEnd(replay, prev?.step ?? '', change, ts, heir, options.reasonOf);
    } else if (change.kind === 'decision') {
      applyDecision(replay, prev, next, change, ts);
    } else if (change.kind === 'run.resumed') {
      closeWait(replay, ts);
    }
    prev = next;
  }

  if (replay.openStep) replay.openStep.state = 'running';
  if (run.session) {
    const liveRef = replay.sessionMap.get(heir(run.session));
    if (liveRef) liveRef.live = true;
  }

  const at = Date.parse(ledger[0]!.at);
  const moved = Date.parse(ledger.at(-1)!.at);
  const wait = replay.openWait ? { what: replay.openWait.text ?? '', at: replay.openWait.at } : undefined;
  const state = runStateOf(run, wait !== undefined);
  const ended = state === 'done' || state === 'failed' || state === 'stopped';
  const why = state === 'failed'
    ? (replay.lastSession ? options.reasonOf?.(replay.lastSession) : undefined) ?? (replay.lastTimedOut ? 'timeout' : undefined)
    : undefined;
  const rounds = replay.stepCounts.size ? Math.max(...replay.stepCounts.values()) : 0;

  return {
    at,
    ...(ended ? { end: moved } : {}),
    moved,
    state,
    ...(why ? { why } : {}),
    steps: buildSteps(run, state, replay.stepTimes),
    ...(wait ? { wait } : {}),
    rounds,
    returned: replay.returned,
    sessions: [...replay.sessionMap.values()],
    trail: replay.trail,
  };
}

function taskSessionOf(run: Run, progress: RunProgress, options: WorkflowTasksOptions): string | undefined {
  const heir = options.heir ?? ((id: string) => id);
  if (run.session) return heir(run.session);
  const fallback = options.sessionOf?.(run.wi);
  if (fallback) return heir(fallback);
  return progress.sessions.at(-1)?.session;
}

function toTaskRun(run: Run, progress: RunProgress, options: WorkflowTasksOptions): TaskRun {
  const def = run.lane.header.lane;
  const boundTo = typeof run.lane.boundTo === 'string' && run.lane.boundTo ? run.lane.boundTo : undefined;
  const session = taskSessionOf(run, progress, options);
  return {
    id: run.wi,
    kind: 'workflow',
    def,
    name: def,
    ...(boundTo ? { project: boundTo } : {}),
    at: progress.at,
    ...(progress.end !== undefined ? { end: progress.end } : {}),
    state: progress.state,
    ...(progress.why ? { why: progress.why } : {}),
    ...(progress.returned > 0 ? { returned: progress.returned } : {}),
    steps: progress.steps.map(step => ({
      name: step.name,
      ...(step.at !== undefined ? { at: step.at } : {}),
      ...(step.end !== undefined ? { end: step.end } : {}),
      state: step.state === 'wait' ? 'now' : step.state,
    })),
    ...(session ? { session } : {}),
  };
}

export function workflowTasks(options: WorkflowTasksOptions): TasksReply {
  const all: TaskRun[] = [];
  for (const run of options.source.list()) {
    if (!isRunID(run.wi)) continue;
    const progress = describeRun(run, options.source.ledger(run.wi), options);
    if (progress) all.push(toTaskRun(run, progress, options));
  }
  all.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));

  const { from, to } = options;
  const beforeStart = options.before ?? from - (to - from);
  const runs: TaskRun[] = [];
  const recent: Record<string, TaskRun[]> = {};
  const before: Record<string, { runs: number; done: number }> = {};

  for (const task of all) {
    const list = recent[task.def] ?? (recent[task.def] = []);
    if (list.length < recentLimit) list.push(task);

    if (task.at >= from && task.at <= to) {
      runs.push(task);
    } else if (task.at >= beforeStart && task.at < from) {
      const key = task.project ?? '';
      const bucket = before[key] ?? (before[key] = { runs: 0, done: 0 });
      bucket.runs++;
      if (task.state === 'done') bucket.done++;
    }
  }

  return { runs, recent, before };
}
