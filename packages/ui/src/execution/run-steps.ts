import {
  conditionalBranchWhen,
  conditionalSteps,
  forwardEdges,
  ownerPausedWhy,
  type LaneNext,
  type LanePipeline,
  type RunMembers,
} from '@polyforge/contract';
import {
  project,
  stepEndOutcome,
  type Decision,
  type LedgerEntry,
  type Run,
  type StepEnded,
  type ToolDone,
} from '@polyforge/execution/model';
import { queues } from './step-tool.ts';

export type RunStepsHeader = {
  max_rework?: number;
  pipelines?: readonly LanePipeline[];
  steps: readonly {
    id: string;
    run: string;
    budget?: string;
    metric?: string;
    next?: readonly LaneNext[];
    back?: readonly string[];
  }[];
};
export type RunStepsInput = {
  header: RunStepsHeader; ledger: readonly LedgerEntry[]; now: number; skip?: readonly string[];
  woken?: RunMembers['woken'];
  quota?: RunMembers['quota'];
  readAt?: number;
};
export type RunStepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'stopped' | 'interrupted';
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
  conditional?: boolean;
  branchWhen?: string;
  backFrom?: string[];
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
  outcome?: 'failed' | 'stopped' | 'interrupted';
  queued?: boolean;
  model?: string;
  heldMs?: number;
};
type StepState = {
  attempt?: Attempt;
  round: number;
  reworks: number;
  backFrom: string[];
  sessions: RunStepSession[];
  decisions: RunDecisionView[];
};
const wholeActions: readonly Decision['action'][] = ['accept', 'done', 'fail', 'park'];
const budgetUnits: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

export function budgetToMs(budget: string | undefined): number | undefined {
  const value = budget?.trim();
  if (!value) return;
  let total = 0;
  let at = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    if (match.index !== at) return;
    total += Number(match[1]) * budgetUnits[match[2]!]!;
    at = match.index + match[0].length;
  }
  if (!at || at !== value.length) return;
  return total;
}

function endedOutcome(change: StepEnded | ToolDone): 'failed' | 'stopped' | 'interrupted' | undefined {
  const outcome = stepEndOutcome(change);
  if (outcome === 'done') return undefined;
  return outcome === 'timeout' ? 'failed' : outcome;
}

export const stateText: Record<RunStepState, string> = {
  pending: '未开始', running: '运行中', done: '已完成', failed: '失败', skipped: '已跳过', stopped: '已停止', interrupted: '已中断',
};
export const stateIcon = (state: RunStepState, waiting = false): string =>
  waiting ? '!' : { pending: '', running: '', done: '✓', failed: '✕', skipped: '–', stopped: '✕', interrupted: '✕' }[state];

export const stepWord = ({ word, state, round, startedAt }: RunStepView) =>
  word ?? (state === 'pending' && !startedAt && round > 1 ? `等第 ${round} 轮` : undefined);

export function turnRounds(ledger: readonly LedgerEntry[]): (step: string, turn: number) => number | undefined {
  const starts = new Map<string, number>();
  const rounds = new Map<string, number>();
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

function downstreamMap(steps: RunStepsHeader['steps']): Map<string, Set<string>> {
  const adj = new Map<string, string[]>();
  for (const edge of forwardEdges(steps)) {
    const list = adj.get(edge.from);
    if (list) list.push(edge.to);
    else adj.set(edge.from, [edge.to]);
  }
  const map = new Map<string, Set<string>>();
  for (const step of steps) {
    const seen = new Set<string>();
    const queue = [...(adj.get(step.id) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      for (const deeper of adj.get(next) ?? []) queue.push(deeper);
    }
    map.set(step.id, seen);
  }
  return map;
}

function replayLedger(header: RunStepsHeader, ledger: readonly LedgerEntry[]) {
  const states = new Map<string, StepState>();
  const stateOf = (id: string): StepState => {
    let state = states.get(id);
    if (!state) {
      state = { round: 0, reworks: 0, backFrom: [], sessions: [], decisions: [] };
      states.set(id, state);
    }
    return state;
  };
  const indexOf = (id: string) => header.steps.findIndex(step => step.id === id);
  const rewind = (from: number) => {
    if (from < 0) return;
    for (const step of header.steps.slice(from)) delete stateOf(step.id).attempt;
  };
  const forwardSet = new Set(forwardEdges(header.steps).map(edge => `${edge.from}\0${edge.to}`));
  const stepById = new Map(header.steps.map(step => [step.id, step]));
  const visited = new Set<string>();
  const whole: RunDecisionView[] = [];
  const roundOf = turnRounds(ledger);
  let run: Run | undefined;
  let open: string | undefined;
  for (const entry of ledger) {
    const previous = run;
    run = project('', previous, entry);
    const { change, seq, at } = entry;
    const ms = Date.parse(at);
    if (change.kind === 'step.started' || change.kind === 'tool.started') {
      const step = run.step;
      const state = stateOf(step);
      const model = change.kind === 'step.started' ? change.model : undefined;
      visited.add(step);
      state.round = roundOf(step, run.round)!;
      state.attempt = { startedAt: at, startMs: ms, turn: run.round, open: true, ...(model === undefined ? {} : { model }) };
      if (change.kind === 'step.started') {
        state.sessions.push({
          session: change.session,
          at,
          round: state.round,
          turn: run.round,
          ...(model === undefined ? {} : { model }),
        });
      }
      open = step;
    } else if (change.kind === 'step.ended' || change.kind === 'step.handed_off'
      || change.kind === 'step.overtime' || change.kind === 'tool.done') {
      const attempt = stateOf(open ?? run.step).attempt;
      if (attempt?.open) {
        attempt.open = false;
        attempt.endedMs = ms;
        attempt.outcome = endedOutcome(change);
        attempt.queued = change.kind === 'tool.done' && queues(change);
        if ('heldMs' in change) attempt.heldMs = change.heldMs;
      }
      open = undefined;
    } else if (change.kind === 'decision') {
      const from = previous?.step || undefined;
      const to = run.step || undefined;
      const view: RunDecisionView = {
        seq, at, action: change.action, why: change.why,
        ...(change.target === undefined ? {} : { target: change.target }),
        ...(change.evidence === undefined ? {} : { evidence: change.evidence }),
        ...(change.perOwner === undefined ? {} : { perOwner: change.perOwner }),
        ...(change.held || change.why === ownerPausedWhy ? { held: true } : {}),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      };
      if (wholeActions.includes(change.action)) whole.push(view);
      else for (const id of new Set([from, change.target].filter((id): id is string => Boolean(id)))) stateOf(id).decisions.push(view);
      if (previous !== undefined && run.rework > previous.rework) {
        const targetState = stateOf(change.target!);
        targetState.reworks++;
        if (from && !targetState.backFrom.includes(from)) targetState.backFrom.push(from);
        rewind(indexOf(change.target!));
      } else if (change.action === 'next' && change.target && from !== undefined
        && from !== change.target && !forwardSet.has(`${from}\0${change.target}`) && visited.has(change.target)) {
        const targetState = stateOf(change.target);
        if (!targetState.backFrom.includes(from)) targetState.backFrom.push(from);
        if (stepById.get(from)?.back?.includes(change.target)) rewind(indexOf(change.target));
      }
    }
    const queued = header.steps.findIndex(step => stateOf(step.id).attempt?.queued);
    if (change.kind === 'run.resumed' || change.kind === 'decision' && indexOf(run.step) < queued) rewind(queued);
  }
  return { run, whole, stateOf };
}

export function runSteps({ header, ledger, now, skip = [], woken = {}, quota = {}, readAt = now }: RunStepsInput): RunSteps {
  const { run, whole, stateOf } = replayLedger(header, ledger);
  const skipSet = new Set(skip);
  const conditionalSet = conditionalSteps(header.steps);
  const branchWhenMap = conditionalBranchWhen(header.steps);
  const downstream = downstreamMap(header.steps);
  const started = new Set(header.steps.flatMap(step => stateOf(step.id).attempt ? [step.id] : []));
  const steps: RunStepView[] = header.steps.map(step => {
    const state = stateOf(step.id);
    const attempt = state.attempt;
    const conditional = conditionalSet.has(step.id);
    const branchWhen = branchWhenMap.get(step.id);
    const laterStarted = [...(downstream.get(step.id) ?? [])].some(other => started.has(other));
    const record = attempt?.open ? undefined : woken[step.id];
    const live = run?.status === 'active' && Boolean(record?.live);
    const shown = live || !attempt ? record : undefined;
    const status: RunStepState = live ? 'running'
      : attempt ? (attempt.open ? 'running' : attempt.outcome ?? (attempt.queued ? 'pending' : 'done'))
      : skipSet.has(step.id) || (!conditional && laterStarted) ? 'skipped' : 'pending';
    const held = quota[step.id];
    const quotaUntil = held?.until;
    const word = quotaUntil ? '等额度' : run?.status !== 'active' ? undefined
      : live ? step.metric === 'review' ? '在审单元' : '处理来信' : attempt?.queued ? '等合并锁' : shown && status === 'pending' ? '等下一块' : undefined;
    const model = shown?.model ?? attempt?.model;
    const elapsedEnd = attempt?.open
      ? (quotaUntil ? readAt : now) - (held?.heldMs ?? 0)
      : (attempt?.endedMs ?? attempt?.startMs ?? 0) - (attempt?.heldMs ?? 0);
    const durationMs = attempt && !attempt.queued ? Math.max(0, elapsedEnd - attempt.startMs) : undefined;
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
      ...(conditional ? { conditional: true } : {}),
      ...(branchWhen === undefined ? {} : { branchWhen }),
      ...(state.backFrom.length ? { backFrom: [...state.backFrom] } : {}),
    };
  });
  const running = header.steps.find(step => stateOf(step.id).attempt?.open)?.id;
  const current = run?.step || undefined;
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
