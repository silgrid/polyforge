import {
  isRunID, type FailReason, type LaneActionMeta, type RunState, type TaskRun, type TasksReply, type TrailRow,
} from '@polyforge/contract';
import { pendingAsk, workflowRunState } from '../engine/runs.ts';
import { project, scriptEnd, type LedgerEntry, type Run, type StepEnded, type ToolDone } from '../model/run.ts';

export type WorkflowLedgerSource = {
  list(): readonly Run[];
  ledger(runId: string): readonly LedgerEntry[];
  actionMeta?(): Readonly<Record<string, LaneActionMeta>>;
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
  heir(session: string): string;
  reasonOf?(session: string): FailReason | undefined;
  actions?: Readonly<Record<string, LaneActionMeta>>;
};

export type WorkflowTasksOptions = DescribeRunOptions & {
  source: WorkflowLedgerSource;
  from: number;
  to: number;
  before: number;
  sessionOf?(runId: string): string | undefined;
};

const interruptedCauses = new Set(['aborted', 'host_closing', 'station_restart']);
const recentLimit = 14;

function isStepEnd(change: LedgerEntry['change']): change is StepEnded | ToolDone {
  return change.kind === 'step.handed_off'
    || change.kind === 'step.ended'
    || change.kind === 'step.overtime'
    || change.kind === 'tool.done';
}

function stopState(change: StepEnded | ToolDone): 'stopped' | 'broken' | undefined {
  if (change.kind !== 'step.ended' && change.kind !== 'tool.done') return undefined;
  if (change.cause === 'stopped') return 'stopped';
  return change.cause !== undefined && interruptedCauses.has(change.cause) ? 'broken' : undefined;
}

function stepOutcome(
  change: StepEnded | ToolDone,
  session: string | undefined,
  reasonOf?: (session: string) => FailReason | undefined,
): { state: RunState; why?: FailReason } {
  if (change.kind === 'step.overtime') return { state: 'failed', why: 'timeout' };
  if (change.kind === 'tool.done' && change.cause === 'step.overtime') return { state: 'failed', why: 'timeout' };
  const cut = stopState(change);
  if (cut) return { state: cut };
  if (change.kind === 'step.ended') {
    const why = session ? reasonOf?.(session) : undefined;
    return { state: 'failed', ...(why ? { why } : {}) };
  }
  if (change.kind === 'tool.done' && (change.cause !== undefined || scriptEnd(change)?.status === 'fail')) {
    return { state: 'failed' };
  }
  return { state: 'done' };
}

function stepStateOf(state: TaskRun['state'], index: number, curIndex: number, ran: boolean): RunStepState {
  if (state === 'done') return ran ? 'done' : 'next';
  if (index === curIndex) {
    if (state === 'failed') return 'failed';
    return state === 'waiting' ? 'wait' : 'now';
  }
  return index < curIndex && ran ? 'done' : 'next';
}

function buildSteps(run: Run, state: TaskRun['state'], starts: readonly TrailRow[]): RunStepProgress[] {
  const defs = run.lane.header.steps;
  const curIndex = run.step ? defs.findIndex(step => step.id === run.step) : -1;
  return defs.map((step, index) => {
    const last = starts.findLast(row => row.step === step.id);
    return {
      name: step.id,
      ...(last ? { at: last.at } : {}),
      ...(last?.end !== undefined ? { end: last.end } : {}),
      state: stepStateOf(state, index, curIndex, last !== undefined),
    };
  });
}

function collectSessions(starts: readonly TrailRow[], liveSession: string | undefined): RunSessionRef[] {
  const sessions: RunSessionRef[] = [];
  const seen = new Set<string>();
  for (const row of starts) {
    if (!row.session || seen.has(row.session)) continue;
    seen.add(row.session);
    sessions.push({
      session: row.session,
      step: row.step!,
      at: row.at,
      ...(row.session === liveSession ? { live: true } : {}),
    });
  }
  return sessions;
}

function buildTrail(
  runId: string,
  ledger: readonly LedgerEntry[],
  options: DescribeRunOptions,
): { trail: TrailRow[]; returned: number } {
  const trail: TrailRow[] = [];
  let prev: Run | undefined;
  let openStep: TrailRow | undefined;
  let openWait: TrailRow | undefined;
  let returned = 0;

  const closeWait = (ts: number) => {
    if (!openWait) return;
    openWait.end = ts;
    openWait = undefined;
  };

  for (const entry of ledger) {
    const next = project(runId, prev, entry, options.actions);
    const ts = Date.parse(entry.at);
    const { change } = entry;

    if (change.kind === 'step.started' || change.kind === 'tool.started') {
      const step = next.step;
      const round = trail.filter(row => row.kind === 'start' && row.step === step).length + 1;
      const session = change.kind === 'step.started' ? options.heir(change.session) : undefined;
      openStep = { kind: 'start', at: ts, step, round, ...(session ? { session } : {}) };
      trail.push(openStep);
    } else if (isStepEnd(change)) {
      const session = 'session' in change ? options.heir(change.session) : undefined;
      const outcome = stepOutcome(change, session, options.reasonOf);
      openStep!.end = ts;
      openStep!.state = outcome.state;
      if (outcome.why) openStep!.why = outcome.why;
      openStep = undefined;
    } else if (change.kind === 'run.resumed') {
      closeWait(ts);
    } else if (change.kind === 'decision') {
      const step = prev!.step;
      const last = step ? trail.findLast(row => row.kind === 'start' && row.step === step) : undefined;
      if (next.rework > prev!.rework) {
        returned++;
        trail.push({
          kind: 'returned',
          at: ts,
          from: step,
          to: change.target!,
          step,
          ...(last ? { round: last.round } : {}),
          ...(last?.session ? { session: last.session } : {}),
          text: change.why,
        });
      } else if (next.status === 'needs_owner' && !change.held) {
        openWait = {
          kind: 'wait',
          at: ts,
          ...(step ? { step } : {}),
          ...(last?.session ? { session: last.session } : {}),
          text: change.question ?? change.why,
        };
        trail.push(openWait);
      } else if (change.action === 'done' || change.action === 'fail') {
        closeWait(ts);
        trail.push({
          kind: 'closed',
          at: ts,
          state: change.action === 'done' ? 'done' : 'failed',
          text: change.why,
        });
      }
    }
    prev = next;
  }

  if (openStep) openStep.state = 'running';
  return { trail, returned };
}

export function describeRun(run: Run, ledger: readonly LedgerEntry[], options: DescribeRunOptions): RunProgress | undefined {
  if (!ledger.length) return undefined;
  const { trail, returned } = buildTrail(run.wi, ledger, options);
  const starts = trail.filter(row => row.kind === 'start');
  const asked = pendingAsk(run.wi, ledger, options.actions);
  const wait = asked ? { what: asked.decision.question ?? asked.decision.why, at: Date.parse(asked.entry.at) } : undefined;
  const state = workflowRunState(run, wait !== undefined);
  const ended = state === 'done' || state === 'failed' || state === 'stopped';
  const lastEnded = starts.findLast(row => row.end !== undefined);
  const why = state === 'failed' ? (lastEnded?.why ?? 'other') : undefined;
  const liveSession = run.session ? options.heir(run.session) : undefined;
  const rounds = Math.max(0, ...starts.map(row => row.round ?? 0));
  const at = Date.parse(ledger[0]!.at);
  const moved = Date.parse(ledger.at(-1)!.at);

  return {
    at,
    ...(ended ? { end: moved } : {}),
    moved,
    state,
    ...(why ? { why } : {}),
    steps: buildSteps(run, state, starts),
    ...(wait ? { wait } : {}),
    rounds,
    returned,
    sessions: collectSessions(starts, liveSession),
    trail,
  };
}

function taskSessionOf(run: Run, progress: RunProgress, options: WorkflowTasksOptions): string | undefined {
  if (run.session) return options.heir(run.session);
  if (progress.end === undefined) {
    const butler = options.sessionOf?.(run.wi);
    if (butler) return options.heir(butler);
  }
  return progress.trail.findLast(row => row.kind === 'start' && row.session !== undefined)?.session;
}

function toTaskRun(run: Run, progress: RunProgress, options: WorkflowTasksOptions): TaskRun {
  const def = run.lane.header.lane;
  const project = run.lane.boundTo as string | undefined;
  const session = taskSessionOf(run, progress, options);
  return {
    id: run.wi,
    kind: 'workflow',
    def,
    name: def,
    ...(project ? { project } : {}),
    at: progress.at,
    ...(progress.end !== undefined ? { end: progress.end } : {}),
    state: progress.state,
    ...(progress.why ? { why: progress.why } : {}),
    ...(progress.returned > 0 ? { returned: progress.returned } : {}),
    steps: progress.steps.map(step => ({ ...step, state: step.state === 'wait' ? 'now' : step.state })),
    ...(session ? { session } : {}),
  };
}

export function workflowTasks(options: WorkflowTasksOptions): TasksReply {
  const describeOptions: DescribeRunOptions = {
    ...options,
    actions: options.actions ?? options.source.actionMeta?.(),
  };
  const all: TaskRun[] = [];
  for (const run of options.source.list()) {
    if (!isRunID(run.wi)) continue;
    const progress = describeRun(run, options.source.ledger(run.wi), describeOptions);
    if (progress) all.push(toTaskRun(run, progress, options));
  }
  all.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));

  const { from, to } = options;
  const runs: TaskRun[] = [];
  const recent: Record<string, TaskRun[]> = {};
  const before: Record<string, { runs: number; done: number }> = {};

  for (const task of all) {
    const list = recent[task.def] ?? (recent[task.def] = []);
    if (list.length < recentLimit) list.push(task);

    if (task.end === undefined || (task.at >= from && task.at <= to)) {
      runs.push(task);
    }
    if (task.at >= options.before && task.at < from) {
      const key = task.project ?? '';
      const bucket = before[key] ?? (before[key] = { runs: 0, done: 0 });
      bucket.runs++;
      if (task.state === 'done') bucket.done++;
    }
  }

  return { runs, recent, before };
}
