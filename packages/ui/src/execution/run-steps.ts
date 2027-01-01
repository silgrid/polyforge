import { ownerPausedWhy, type RunMembers } from '@polyforge/contract';
import { project, type Decision, type LedgerEntry, type Run } from '@polyforge/execution/model';
import { queues } from './step-tool.ts';

export type RunStepsHeader = { max_rework?: number; steps: readonly { id: string; run: string; budget?: string; metric?: string }[] };
export type RunStepsInput = {
  header: RunStepsHeader; ledger: readonly LedgerEntry[]; now: number; skip?: readonly string[];
  woken?: RunMembers['woken'];
  quota?: RunMembers['quota'];
  readAt?: number;
};
export type RunStepState = 'pending' | 'running' | 'done' | 'skipped' | 'stopped' | 'interrupted';
export type RunStepSession = { session: string; at: string; round: number; turn: number; model?: string };
export type RunDecisionView = {
  seq: number; at: string; action: Decision['action']; target?: string; why: string;
  evidence?: string[]; perOwner?: string; from?: string; to?: string;
  held?: true;
};
export type RunStepView = {
  id: string; state: RunStepState; skipped: boolean; round: number; turn?: number; reworks: number;
  startedAt?: string; durationMs?: number; model?: string; budgetMs?: number;
  sessions: RunStepSession[]; decisions: RunDecisionView[];
  woken?: { session: string; model?: string };
  word?: string;
  quotaUntil?: string;
};
export type RunSteps = {
  steps: RunStepView[]; current?: string; running?: string;
  status?: Run['status']; awaiting?: Run['awaiting'];
  whole: RunDecisionView[]; defaultStep?: string;
};

type Attempt = {
  startedAt: string;
  startMs: number;
  turn: number;
  open: boolean;
  endedMs?: number;
  outcome?: 'stopped' | 'interrupted';
  queued?: boolean;
  model?: string;
  heldMs?: number;
};
type StepState = { attempt?: Attempt; round: number; reworks: number; sessions: RunStepSession[]; decisions: RunDecisionView[] };
const wholeActions: readonly Decision['action'][] = ['accept', 'done', 'fail', 'park'];
const budgetUnits: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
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
function abnormalOutcome(change: LedgerEntry['change']): 'stopped' | 'interrupted' | undefined {
  if (change.kind === 'step.overtime') return 'interrupted';
  if (change.kind === 'step.ended') return change.cause === 'stopped' ? 'stopped' : 'interrupted';
  if ((change.kind === 'step.handed_off' || change.kind === 'tool.done') && change.cause) {
    return change.cause === 'stopped' ? 'stopped' : 'interrupted';
  }
  return undefined;
}

export const stateText: Record<RunStepState, string> = {
  pending: '未开始', running: '运行中', done: '已完成', skipped: '已跳过', stopped: '已停止', interrupted: '已中断',
};
export const stateIcon = (state: RunStepState, waiting = false): string =>
  waiting ? '!' : { pending: '', running: '', done: '✓', skipped: '–', stopped: '✕', interrupted: '✕' }[state];

export const stepWord = ({ word, state, round, startedAt }: RunStepView) => word ?? (state === 'pending' && !startedAt && round > 1 ? `等第 ${round} 轮` : undefined);

export function turnRounds(ledger: readonly LedgerEntry[]): (step: string, turn: number) => number | undefined {
  const starts = new Map<string, number>(), rounds = new Map<string, number>();
  let run: Run | undefined;
  for (const entry of ledger) {
    run = project('', run, entry);
    if (entry.change.kind !== 'step.started' && entry.change.kind !== 'tool.started') continue;
    const round = (starts.get(run.step) ?? 0) + 1;
    starts.set(run.step, round);
    rounds.set(`${run.step}@${run.round}`, round);
  }
  return (step, turn) => rounds.get(`${step}@${turn}`);
}

export function runSteps({ header, ledger, now, skip = [], woken = {}, quota = {}, readAt = now }: RunStepsInput): RunSteps {
  const states = new Map<string, StepState>();
  const stateOf = (id: string): StepState => {
    let state = states.get(id);
    if (!state) { state = { round: 0, reworks: 0, sessions: [], decisions: [] }; states.set(id, state); }
    return state;
  };
  const indexOf = (id: string) => header.steps.findIndex(step => step.id === id);
  const rewind = (from: number) => { if (from >= 0) for (const step of header.steps.slice(from)) delete stateOf(step.id).attempt; };
  let run: Run | undefined, open: string | undefined;
  const whole: RunDecisionView[] = [], roundOf = turnRounds(ledger);
  for (const entry of ledger) {
    const previous = run;
    run = project('', previous, entry);
    const { change, seq, at } = entry, ms = Date.parse(at);
    if (change.kind === 'step.started' || change.kind === 'tool.started') {
      const step = run.step, state = stateOf(step);
      const model = change.kind === 'step.started' ? change.model : undefined;
      state.round = roundOf(step, run.round)!;
      state.attempt = { startedAt: at, startMs: ms, turn: run.round, open: true, ...(model === undefined ? {} : { model }) };
      if (change.kind === 'step.started') state.sessions.push({ session: change.session, at, round: state.round, turn: run.round, ...(model === undefined ? {} : { model }) });
      open = step;
    } else if (change.kind === 'step.ended' || change.kind === 'step.handed_off'
      || change.kind === 'step.overtime' || change.kind === 'tool.done') {
      const attempt = stateOf(open ?? run.step).attempt;
      if (attempt?.open) {
        attempt.open = false;
        attempt.endedMs = ms;
        attempt.outcome = abnormalOutcome(change);
        attempt.queued = change.kind === 'tool.done' && queues(change);
        if ('heldMs' in change) attempt.heldMs = change.heldMs;
      }
      open = undefined;
    } else if (change.kind === 'decision') {
      const from = previous?.step || undefined, to = run.step || undefined;
      const view: RunDecisionView = {
        seq, at, action: change.action, why: change.why,
        ...(change.target === undefined ? {} : { target: change.target }),
        ...(change.evidence === undefined ? {} : { evidence: change.evidence }),
        ...(change.perOwner === undefined ? {} : { perOwner: change.perOwner }),
        ...(change.held || change.why === ownerPausedWhy ? { held: true } : {}),
        ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
      };
      if (wholeActions.includes(change.action)) whole.push(view);
      else for (const id of new Set([from, change.target].filter((id): id is string => Boolean(id)))) stateOf(id).decisions.push(view);
      if (previous !== undefined && run.rework > previous.rework) {
        const target = change.target!;
        stateOf(target).reworks++;
        rewind(indexOf(target));
      }
    }
    const queued = header.steps.findIndex(step => stateOf(step.id).attempt?.queued);
    if (change.kind === 'run.resumed' || change.kind === 'decision' && indexOf(run.step) < queued) rewind(queued);
  }
  const skipSet = new Set(skip);
  const started = new Set(header.steps.flatMap(step => stateOf(step.id).attempt ? [step.id] : []));
  const steps: RunStepView[] = header.steps.map((step, index) => {
    const state = stateOf(step.id), attempt = state.attempt;
    const laterStarted = header.steps.slice(index + 1).some(other => started.has(other.id));
    const record = attempt?.open ? undefined : woken[step.id], live = run?.status === 'active' && Boolean(record?.live);
    const shown = live || !attempt ? record : undefined;
    const status: RunStepState = live ? 'running' : attempt ? (attempt.open ? 'running' : attempt.outcome ?? (attempt.queued ? 'pending' : 'done'))
      : skipSet.has(step.id) || laterStarted ? 'skipped' : 'pending';
    const held = quota[step.id], quotaUntil = held?.until;
    const word = quotaUntil ? '等额度' : run?.status !== 'active' ? undefined
      : live ? step.metric === 'review' ? '在审单元' : '处理来信' : attempt?.queued ? '等合并锁' : shown && status === 'pending' ? '等下一块' : undefined;
    const model = shown?.model ?? attempt?.model;
    const durationMs = attempt && !attempt.queued ? Math.max(0, (attempt.open ? (quotaUntil ? readAt : now) - (held?.heldMs ?? 0) : (attempt.endedMs ?? attempt.startMs) - (attempt.heldMs ?? 0)) - attempt.startMs) : undefined;
    return {
      id: step.id, state: status, skipped: status === 'skipped', round: attempt ? state.round : state.round + 1, reworks: state.reworks,
      ...(attempt ? { startedAt: attempt.startedAt, turn: attempt.turn } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(model === undefined ? {} : { model }),
      ...(budgetToMs(step.budget) === undefined ? {} : { budgetMs: budgetToMs(step.budget)! }),
      sessions: state.sessions, decisions: state.decisions,
      ...(shown ? { woken: shown } : {}),
      ...(word === undefined ? {} : { word }),
      ...(quotaUntil === undefined ? {} : { quotaUntil }),
    };
  });
  const running = header.steps.find(step => stateOf(step.id).attempt?.open)?.id, current = run?.step || undefined;
  const defaultStep = running ?? current ?? header.steps[0]?.id;
  return {
    steps,
    ...(current === undefined ? {} : { current }),
    ...(running === undefined ? {} : { running }),
    ...(run ? { status: run.status, awaiting: run.awaiting } : {}),
    whole,
    ...(defaultStep === undefined ? {} : { defaultStep }),
  };
}
