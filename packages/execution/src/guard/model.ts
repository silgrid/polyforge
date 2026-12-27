export interface LaneSnapshot {
  project: string;
  header: {
    lane: string;
    max_rework?: number;
    exclusive?: boolean;
    steps: readonly { id: string; run: string; budget?: string; brief?: string }[];
  };
  [key: string]: unknown;
}

export type Expect = { step: string; round: number };
export type Decision = {
  kind: 'decision';
  // `accept` only replays rows of older ledgers; remove it before v0.3.0 is released.
  action: 'next' | 'rework' | 'accept' | 'park' | 'done' | 'fail';
  target?: string;
  why: string;
  evidence?: string[];
  perOwner?: string;
  released?: true;
  /** The park puts a question to the owner. */
  asked?: true;
};
export type StepStarted = { kind: 'step.started'; step: string; session: string; model?: string };
export type StepEnded = {
  kind: 'step.ended' | 'step.handed_off' | 'step.overtime'; session: string; cause?: string;
  /** What the step waited for its account's allowance, when it did: none of its work. */
  heldMs?: number;
};
export type Tool = 'sync' | 'publish' | 'merge';
export type ToolStarted = { kind: 'tool.started'; tool: Tool; step?: string };
export type ToolDone = { kind: 'tool.done'; tool: Tool; cause?: string; result?: unknown };
export type Change = Decision | StepStarted | StepEnded | ToolStarted | ToolDone | { kind: 'run.resumed'; settings?: FrozenSettings } | { kind: 'run.settings'; settings: FrozenSettings };
export type FrozenSettings = Record<string, unknown>;
type Opened = { kind: 'run.opened'; lane: LaneSnapshot; settings: FrozenSettings };
export type LedgerEntry = { seq: number; at: string; change: Opened | Change };
export type DecisionComment = Expect & { wi: string; ledgerSeq: number; decision: Decision };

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
}

/** Which round of a step runs, as the pages count it: how often the step started. The run's own round counts its decisions too. */
export const startsOf = (ledger: readonly LedgerEntry[], step: string): number =>
  ledger.filter(({ change }) => change.kind === 'step.started' ? change.step === step
    : change.kind === 'tool.started' && (change.step ?? change.tool) === step).length;

export function returnedToDraft(run: Run): boolean {
  return run.status === 'needs_owner' && run.awaiting === null;
}

/** Whether a run still needs a ticket butler: active, or parked without being returned to draft. */
export function ticketOpen(run: Run): boolean {
  return run.status === 'active' || (run.status === 'needs_owner' && !returnedToDraft(run));
}

export function project(wi: string, previous: Run | undefined, entry: LedgerEntry): Run {
  const { seq, change } = entry;
  if (change.kind === 'run.opened') {
    if (previous) throw new Error('Run already open');
    return {
      wi, lane: change.lane, settings: change.settings, seq,
      step: '', round: 0, rework: 0, status: 'active', awaiting: 'butler',
    };
  }
  if (!previous || previous.seq + 1 !== seq) throw new Error(`Missing ledger entry before ${seq}`);
  const run = { ...previous, seq };
  if (change.kind === 'run.settings') {
    if (run.status === 'done' || run.status === 'fail') throw new Error(`Run is ${run.status}`);
    return { ...run, settings: change.settings };
  }
  if (change.kind === 'run.resumed') {
    if (run.status !== 'needs_owner') throw new Error('Run is not parked');
    if (returnedToDraft(run) && !change.settings) throw new Error('A fresh claim is required');
    return { ...run, settings: change.settings ?? run.settings, status: 'active', awaiting: 'butler', round: run.round + 1 };
  }
  if (run.status === 'needs_owner' && change.kind === 'decision' && change.action === 'fail') run.awaiting = 'butler';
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
      if (run.awaiting !== 'butler') throw new Error('Run is busy');
      const session = change.kind === 'step.started';
      const step = session ? change.step : change.step ?? change.tool;
      const mode = session ? 'session' : `tool:${change.tool}`;
      const spec = run.lane.header.steps.find(s => s.id === step);
      if (spec?.run !== mode && !(session && spec?.run === 'tool:sync' && spec.brief)) {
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
    case 'decision': {
      if (run.awaiting !== 'butler') throw new Error('Run is busy');
      if (!change.why.trim()) throw new Error('Decision requires a reason');
      // Consume the CAS even when the butler picks the same step again.
      run.round++;
      switch (change.action) {
        case 'accept': break;
        case 'next': case 'rework':
          if (!run.lane.header.steps.some(s => s.id === change.target)) throw new Error('Unknown target');
          if (change.action === 'rework') {
            if (run.rework >= (run.lane.header.max_rework ?? 2)) {
              if (!change.released) {
                run.status = 'needs_owner';
                run.awaiting = 'owner';
                break;
              }
            }
            run.rework++;
          }
          run.step = change.target!;
          run.awaiting = 'butler';
          break;
        case 'park':
          run.status = 'needs_owner';
          run.awaiting = change.target ? null : 'owner';
          if (change.target) {
            run.step = change.target;
            run.rework = 0;
          }
          break;
        case 'done': case 'fail':
          run.status = change.action;
          run.awaiting = null;
          break;
        default: throw new Error('Unknown decision');
      }
      break;
    }
    default: throw new Error('Unknown change');
  }
  return run;
}
