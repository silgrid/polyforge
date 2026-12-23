import { project, type Decision, type LedgerEntry, type Run } from '@polyforge/execution/model';

export type RunStepsHeader = { max_rework?: number; steps: readonly { id: string; run: string; budget?: string }[] };
export type RunStepsInput = { header: RunStepsHeader; ledger: readonly LedgerEntry[]; now: number; skip?: readonly string[] };
export type RunStepState = 'pending' | 'running' | 'done' | 'skipped' | 'stopped';
export type RunStepSession = { session: string; at: string; round: number; model?: string };
export type RunDecisionView = {
  seq: number; at: string; action: Decision['action']; target?: string; why: string;
  evidence?: string[]; perOwner?: string; from?: string; to?: string;
};
export type RunStepView = {
  id: string; state: RunStepState; skipped: boolean; round: number; reworks: number;
  startedAt?: string; durationMs?: number; model?: string; budget?: string; budgetMs?: number;
  sessions: RunStepSession[]; decisions: RunDecisionView[];
};
export type RunSteps = {
  steps: RunStepView[]; current?: string; running?: string;
  status?: Run['status']; awaiting?: Run['awaiting'];
  whole: RunDecisionView[]; rejected?: string; defaultStep?: string;
};

type Attempt = { startedAt: string; startMs: number; open: boolean; endedMs?: number; stopped?: boolean; model?: string };
type StepState = { attempt?: Attempt; round: number; reworks: number; sessions: RunStepSession[]; decisions: RunDecisionView[] };
const wholeActions: readonly Decision['action'][] = ['accept', 'done', 'fail', 'park'];
const budgetUnits: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
/** A step budget such as 1h30m or 500ms as milliseconds; undefined when empty or malformed. */
export function budgetToMs(budget: string | undefined): number | undefined {
  const value = budget?.trim();
  if (!value) return;
  let total = 0, at = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    if (match.index !== at) return;
    total += Number(match[1]) * budgetUnits[match[2]!]!;
    at = match.index + match[0].length;
  }
  if (!at || at !== value.length) return;
  return total;
}
const abnormal = (change: LedgerEntry['change']) =>
  change.kind === 'step.ended' || change.kind === 'step.overtime'
  || ((change.kind === 'step.handed_off' || change.kind === 'tool.done') && Boolean(change.cause));

export function runSteps({ header, ledger, now, skip = [] }: RunStepsInput): RunSteps {
  const states = new Map<string, StepState>();
  const stateOf = (id: string): StepState => {
    let state = states.get(id);
    if (!state) { state = { round: 1, reworks: 0, sessions: [], decisions: [] }; states.set(id, state); }
    return state;
  };
  let run: Run | undefined, open: string | undefined;
  const whole: RunDecisionView[] = [], decisions: Decision[] = [];
  for (const entry of ledger) {
    const previous = run;
    run = project('', previous, entry);
    const { change, seq, at } = entry, ms = Date.parse(at);
    if (change.kind === 'step.started' || change.kind === 'tool.started') {
      const step = run.step, state = stateOf(step);
      const model = change.kind === 'step.started' ? change.model : undefined;
      state.round = 1 + state.reworks;
      state.attempt = { startedAt: at, startMs: ms, open: true, ...(model === undefined ? {} : { model }) };
      if (change.kind === 'step.started') state.sessions.push({ session: change.session, at, round: state.round, ...(model === undefined ? {} : { model }) });
      open = step;
    } else if (change.kind === 'step.ended' || change.kind === 'step.handed_off'
      || change.kind === 'step.overtime' || change.kind === 'tool.done') {
      const attempt = stateOf(open ?? run.step).attempt;
      if (attempt?.open) { attempt.open = false; attempt.endedMs = ms; attempt.stopped = abnormal(change); }
      open = undefined;
    } else if (change.kind === 'decision') {
      decisions.push(change);
      const from = previous?.step || undefined, to = run.step || undefined;
      const view: RunDecisionView = {
        seq, at, action: change.action, why: change.why,
        ...(change.target === undefined ? {} : { target: change.target }),
        ...(change.evidence === undefined ? {} : { evidence: change.evidence }),
        ...(change.perOwner === undefined ? {} : { perOwner: change.perOwner }),
        ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
      };
      if (wholeActions.includes(change.action)) whole.push(view);
      else for (const id of new Set([from, change.target].filter((id): id is string => Boolean(id)))) stateOf(id).decisions.push(view);
      if (previous !== undefined && run.rework > previous.rework) {
        const target = change.target!;
        stateOf(target).reworks++;
        const index = header.steps.findIndex(step => step.id === target);
        if (index >= 0) for (const step of header.steps.slice(index)) { const state = stateOf(step.id); delete state.attempt; state.round = 1; }
      }
    }
  }
  const skipSet = new Set(skip);
  const started = new Set(header.steps.flatMap(step => stateOf(step.id).attempt ? [step.id] : []));
  const steps: RunStepView[] = header.steps.map((step, index) => {
    const state = stateOf(step.id), attempt = state.attempt;
    const laterStarted = header.steps.slice(index + 1).some(other => started.has(other.id));
    const status: RunStepState = attempt ? (attempt.open ? 'running' : attempt.stopped ? 'stopped' : 'done')
      : skipSet.has(step.id) || laterStarted ? 'skipped' : 'pending';
    const durationMs = attempt ? Math.max(0, (attempt.open ? now : attempt.endedMs ?? attempt.startMs) - attempt.startMs) : undefined;
    return {
      id: step.id, state: status, skipped: status === 'skipped', round: state.round, reworks: state.reworks,
      ...(attempt ? { startedAt: attempt.startedAt } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(attempt?.model === undefined ? {} : { model: attempt.model }),
      ...(step.budget === undefined ? {} : { budget: step.budget }),
      ...(budgetToMs(step.budget) === undefined ? {} : { budgetMs: budgetToMs(step.budget)! }),
      sessions: state.sessions, decisions: state.decisions,
    };
  });
  const running = steps.find(step => step.state === 'running')?.id, current = run?.step || undefined;
  const last = decisions.at(-1), prior = decisions.at(-2);
  const rejected = last?.action === 'rework' && prior?.action === 'accept' ? last.why : undefined;
  const defaultStep = running ?? current ?? header.steps[0]?.id;
  return {
    steps,
    ...(current === undefined ? {} : { current }),
    ...(running === undefined ? {} : { running }),
    ...(run ? { status: run.status, awaiting: run.awaiting } : {}),
    whole,
    ...(rejected === undefined ? {} : { rejected }),
    ...(defaultStep === undefined ? {} : { defaultStep }),
  };
}
