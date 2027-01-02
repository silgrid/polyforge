import {
  frozenWorkflowVersion, mainPathSteps, pinVersion, stepUsesSession,
  type FrozenWorkflowLane, type LaneActionMeta, type LaneNext, type LanePipeline,
} from '@polyforge/contract';

export { pinVersion };

export interface LaneSnapshot {
  project: string;
  header: {
    lane: string;
    max_rework?: number;
    exclusive?: boolean;
    pipelines?: readonly LanePipeline[];
    steps: readonly {
      id: string;
      run: string;
      script?: string;
      budget?: string;
      brief?: string;
      interrupt?: string;
      next?: readonly LaneNext[];
    }[];
  };
  [key: string]: unknown;
}

export type Expect = { step: string; round: number };
export type Choice = { id: string; label: string; recommended?: boolean };
export type Decision = {
  kind: 'decision';
  action: 'next' | 'rework' | 'accept' | 'park' | 'done' | 'fail';
  target?: string;
  why: string;
  evidence?: string[];
  perOwner?: string;
  released?: true;
  question?: string;
  options?: Choice[];
  held?: true;
};
export type StepStarted = { kind: 'step.started'; step: string; session: string; model?: string; inputs?: Record<string, string> };
export type StepEnded = {
  kind: 'step.ended' | 'step.handed_off' | 'step.overtime'; session: string; cause?: string;
  heldMs?: number;
};
export type Tool = string;
export type ToolStarted = { kind: 'tool.started'; tool: Tool; step?: string };
export type ToolDone = { kind: 'tool.done'; tool: Tool; cause?: string; result?: unknown };
export type ScriptEnd = { status: 'done' | 'fail' | 'ask'; exit: number; text: string; fields: Record<string, string>; log: string; output: string };
export type Change = Decision | StepStarted | StepEnded | ToolStarted | ToolDone | RunResumed | { kind: 'run.settings'; settings: FrozenSettings; opener?: string };
export type RunResumed = { kind: 'run.resumed'; settings?: FrozenSettings; note?: string };
export const movesRun = ({ kind }: LedgerEntry['change']) => kind !== 'run.settings';
export type FrozenSettings = Record<string, unknown>;
type Opened = { kind: 'run.opened'; lane: LaneSnapshot; settings: FrozenSettings };
export type LedgerEntry = { seq: number; at: string; change: Opened | Change };

export interface Run extends Expect {
  wi: string;
  lane: LaneSnapshot;
  settings: FrozenSettings;
  seq: number;
  rework: number;
  status: 'active' | 'needs_owner' | 'done' | 'fail';
  awaiting: 'butler' | 'session' | 'tool' | 'owner' | null;
  session?: string;
  tool?: Tool;
  held?: true;
  opener?: string;
}

export const startsOf = (ledger: readonly LedgerEntry[], step: string): number =>
  ledger.filter(({ change }) => change.kind === 'step.started' ? change.step === step
    : change.kind === 'tool.started' && (change.step ?? change.tool) === step).length;

export const standsStill = (run: Run | undefined): boolean => run?.held === true;

export const stoodAt = (run: Run | undefined, ledger: readonly LedgerEntry[]) =>
  run?.status === 'needs_owner' ? ledger.findLast(({ change }) => movesRun(change))!.seq : undefined;

export function returnedToDraft(run: Run): boolean {
  return run.status === 'needs_owner' && run.awaiting === null;
}

const isBackgroundAction = (tool: string, actions?: Readonly<Record<string, LaneActionMeta>>) =>
  actions?.[tool] ? actions[tool]!.mode !== 'inline' : tool === 'script';

export const startsStep = (change: LedgerEntry['change'], actions?: Readonly<Record<string, LaneActionMeta>>) =>
  change.kind === 'step.started' || (change.kind === 'tool.started' && isBackgroundAction(change.tool, actions));

export const clearsSteps = ({ tool }: Run, actions?: Readonly<Record<string, LaneActionMeta>>) =>
  Boolean(tool && (actions ? actions[tool]?.alone : tool !== 'script'));

export const holdsHost = (run: Run, actions?: Readonly<Record<string, LaneActionMeta>>) => clearsSteps(run, actions) ||
  Boolean(run.tool && run.lane.header.steps.find(({ id }) => id === run.step)?.interrupt === 'never');

export const busy = ({ tool, step }: Run, actions?: Readonly<Record<string, LaneActionMeta>>) => {
  if (!tool || !isBackgroundAction(tool, actions)) return new Error('Run is busy');
  return new Error(`${actions?.[tool]?.label ?? '脚本'} ${step} 还在运行`);
};

export const scriptEnd = (change: LedgerEntry['change'] | undefined) =>
  change?.kind === 'tool.done' && change.tool === 'script' ? change.result as ScriptEnd | undefined : undefined;

export type StepEndOutcome = 'done' | 'failed' | 'stopped' | 'interrupted' | 'timeout';

const interruptedCauses = new Set(['aborted', 'host_closing', 'station_restart']);

export function stepEndOutcome(change: StepEnded | ToolDone): StepEndOutcome {
  if (change.kind === 'step.overtime') return 'timeout';
  if (change.kind === 'tool.done' && change.cause === 'step.overtime') return 'timeout';
  if (change.cause === 'stopped') return 'stopped';
  if (change.cause !== undefined && interruptedCauses.has(change.cause)) return 'interrupted';
  if (change.kind === 'step.ended') return 'failed';
  if (change.kind === 'tool.done' && (change.cause !== undefined || scriptEnd(change)?.status === 'fail')) return 'failed';
  if (change.kind === 'step.handed_off' && change.cause !== undefined) return 'interrupted';
  return 'done';
}

export function runOpen(run: Run): boolean {
  return run.status === 'active' || (run.status === 'needs_owner' && !returnedToDraft(run));
}

export function budget(run: Run, fallback: number) {
  const text = run.lane.header.steps.find(s => s.id === run.step)?.budget;
  if (text === undefined) return fallback;
  const units: Record<string, number> = { h: 3600000, m: 60000, s: 1000, ms: 1 };
  let ms = 0;
  const rest = text.replace(/(\d+(?:\.\d+)?)(ms|h|m|s)/g, (_, n, unit) => {
    ms += Number(n) * units[unit];
    return '';
  });
  if (rest || !ms) throw new Error('Invalid step budget');
  return ms;
}

function applyDecision(run: Run, change: Decision) {
  if (!change.why.trim()) throw new Error('Decision requires a reason');
  // Consume the CAS even when the butler picks the same step again.
  run.round++;
  switch (change.action) {
    case 'accept': return;
    case 'next': case 'rework':
      if (!run.lane.header.steps.some(s => s.id === change.target)) throw new Error('Unknown target');
      if (change.action === 'rework') {
        if (run.rework >= (run.lane.header.max_rework ?? 2) && !change.released) {
          run.status = 'needs_owner';
          run.awaiting = 'owner';
          return;
        }
        run.rework++;
      }
      run.step = change.target!;
      run.awaiting = 'butler';
      return;
    case 'park':
      run.status = 'needs_owner';
      run.awaiting = change.target ? null : 'owner';
      if (change.held) run.held = true;
      if (change.target) {
        run.step = change.target;
        run.rework = 0;
      }
      return;
    case 'done': case 'fail':
      run.status = change.action;
      run.awaiting = null;
      delete run.held;
      return;
    default: throw new Error('Unknown decision');
  }
}

export function project(
  runId: string,
  previous: Run | undefined,
  entry: LedgerEntry,
  actions?: Readonly<Record<string, LaneActionMeta>>,
): Run {
  const { seq, change } = entry;
  if (change.kind === 'run.opened') {
    if (previous) throw new Error('Run already open');
    return {
      wi: runId, lane: change.lane, settings: change.settings, seq,
      step: '', round: 0, rework: 0, status: 'active', awaiting: 'butler',
    };
  }
  if (!previous || previous.seq + 1 !== seq) throw new Error(`Missing ledger entry before ${seq}`);
  const run = { ...previous, seq };
  if (change.kind === 'run.settings') {
    if (run.status === 'done' || run.status === 'fail') throw new Error(`Run is ${run.status}`);
    return { ...run, settings: change.settings, ...(change.opener !== undefined && { opener: change.opener }) };
  }
  if (change.kind === 'run.resumed') {
    if (run.status !== 'needs_owner') throw new Error('Run is not parked');
    if (returnedToDraft(run) && !change.settings) throw new Error('A fresh claim is required');
    delete run.held;
    return { ...run, settings: change.settings ?? run.settings, status: 'active', awaiting: 'butler', round: run.round + 1 };
  }
  if (run.status === 'needs_owner' && change.kind === 'decision' && (change.action === 'fail' || change.held)) run.awaiting = 'butler';
  else if (run.status !== 'active') throw new Error(`Run is ${run.status}`);
  switch (change.kind) {
    case 'step.ended': case 'step.handed_off': case 'step.overtime':
      if (run.session !== change.session) throw new Error('Not the current session');
      delete run.session;
      run.awaiting = 'butler';
      break;
    case 'tool.done':
      if (run.tool !== change.tool) throw new Error('Not the current tool');
      delete run.tool;
      run.awaiting = 'butler';
      break;
    case 'step.started': case 'tool.started': {
      if (run.awaiting !== 'butler') throw busy(run, actions);
      const session = change.kind === 'step.started';
      const step = session ? change.step : change.step ?? change.tool;
      const mode = session ? 'session' : `tool:${change.tool}`;
      const spec = run.lane.header.steps.find(s => s.id === step);
      if (!spec || (session ? !stepUsesSession(spec, actions) : spec.run !== mode)) {
        throw new Error(`Unknown ${mode} step: ${step}`);
      }
      run.step = step;
      run.round++;
      if (session) {
        run.session = change.session;
        run.awaiting = 'session';
      } else {
        run.tool = change.tool;
        run.awaiting = 'tool';
      }
      break;
    }
    case 'decision':
      if (run.awaiting !== 'butler') throw busy(run, actions);
      applyDecision(run, change);
      break;
    default: throw new Error('Unknown change');
  }
  return run;
}

export function frozenWorkflowFacts(run: Pick<Run, 'step' | 'lane'>): {
  workflow: string;
  workflowVersion?: string;
  stepIndex?: number;
  stepCount: number;
} {
  const lane = run.lane as LaneSnapshot & FrozenWorkflowLane;
  const workflowVersion = frozenWorkflowVersion(lane);
  const main = mainPathSteps(lane.header.steps);
  const stepCount = main.length;
  const at = run.step ? main.findIndex(step => step.id === run.step) : -1;
  return {
    workflow: lane.header.lane,
    ...(workflowVersion ? { workflowVersion } : {}),
    ...(at >= 0 ? { stepIndex: at + 1 } : {}),
    stepCount,
  };
}

export function lastRound(
  runId: string,
  ledger: readonly LedgerEntry[],
  of: (step: string) => boolean,
  actions?: Readonly<Record<string, LaneActionMeta>>,
): number {
  let run: Run | undefined;
  let round = 0;
  for (const entry of ledger) {
    run = project(runId, run, entry, actions);
    if (startsStep(entry.change, actions) && of(run.step)) round = run.round;
  }
  return round;
}
