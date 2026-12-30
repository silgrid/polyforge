import type { Harness, SubagentRun, SubagentWorktree, ToolArgs, ToolDiff } from '@polyforge/contract';
import type { HistoryImage, ToolEvent } from '@polyforge/contract';

export type ToolRun = {
  key: string;
  name: string;
  status: 'running' | 'success' | 'error' | 'unknown';
  partial?: string;
  result?: string;
  ended?: true;
  args?: ToolArgs;
  diff?: ToolDiff;
  agent?: SubagentRun;
  worktree?: SubagentWorktree;
  images?: HistoryImage[];
  startedAt?: number;
  seq?: number;
  unanchored?: true;
  harness?: Harness;
};

export type ToolRuns = {
  turn: number;
  finished: boolean;
  live: boolean;
  previous: ToolRun[];
  current: ReadonlyMap<string, ToolRun>;
};

export const emptyToolRuns: ToolRuns = { turn: 0, finished: false, live: false, previous: [], current: new Map() };

export type ToolAction = (ToolEvent & { seenAt?: number; seq?: number }) | { type: 'turn-start' | 'turn-end' | 'stream-gap' | 'stream-running' }
  | { type: 'history'; keys: ReadonlySet<string>; before?: number };

function markUnknown(run: ToolRun): ToolRun {
  return run.status === 'running' ? { ...run, status: 'unknown' } : run;
}

export function reduceToolRuns(state: ToolRuns, action: ToolAction): ToolRuns {
  if (action.type === 'turn-start' || (action.type === 'stream-running' && state.finished)) {
    return {
      turn: state.turn + 1,
      finished: false,
      live: true,
      previous: [...state.previous, ...Array.from(state.current.values(), markUnknown)],
      current: new Map(),
    };
  }
  if (action.type === 'stream-running') return state.live ? state : { ...state, live: true };
  if (action.type === 'history') {
    const kept = (run: ToolRun) => action.keys.has(run.key) || run.status === 'running' || run.agent?.status === 'running';
    const previous = state.previous.filter(kept);
    const ended = state.finished && !state.live;
    const since = (run: ToolRun) => action.before === undefined || run.seq === undefined || run.seq > action.before;
    const current = [...state.current].filter(([, run]) => kept(run) || (!ended && (since(run) || run.status === 'unknown')));
    if (previous.length === state.previous.length && current.length === state.current.size) return state;
    return { ...state, previous, current: new Map(current) };
  }
  if (action.type === 'turn-end' || action.type === 'stream-gap') {
    const finished = state.finished || action.type === 'turn-end';
    const active = [...state.current].filter(([, run]) => run.status === 'running');
    if (!active.length) return state.finished === finished && !state.live ? state : { ...state, finished, live: false };
    const current = new Map(state.current);
    for (const [id, run] of active) current.set(id, markUnknown(run));
    return { ...state, finished, live: false, current };
  }
  if (action.type !== 'tool') return state;

  const { toolCallId, toolName, toolKey, phase } = action;
  const id = toolKey ?? toolCallId;
  const earlier = !state.current.has(id) && phase === 'agent' && toolKey ? state.previous.findLastIndex(run => run.key === toolKey) : -1;
  const existing = state.current.get(id) ?? state.previous[earlier];
  if (existing && (existing.name !== toolName || (phase === 'start' && existing.status !== 'unknown') || (existing.ended && phase !== 'end' && phase !== 'agent'))) return state;
  const initialStatus = state.finished ? 'unknown' : 'running';
  let run: ToolRun = existing ?? { key: toolKey ?? `${state.turn}:${toolCallId}`, name: toolName, status: initialStatus,
    ...(action.seq !== undefined ? { seq: action.seq } : {}), ...(phase === 'agent' ? { unanchored: true as const } : {}) };
  if (phase === 'start') {
    run = { ...run, status: initialStatus, ...(action.args ? { args: action.args } : {}) };
    const startedAt = action.startedAt ?? action.seenAt;
    if (startedAt !== undefined && run.startedAt === undefined) run = { ...run, startedAt };
  } else if (phase === 'update') {
    // Pi sends cumulative snapshots.
    const partial = action.output ?? run.partial;
    if (existing && run.partial === partial && run.status === initialStatus) return state;
    run = { ...run, partial, status: initialStatus };
  } else if (phase === 'agent') {
    run = { ...run, agent: action.agent };
  } else {
    const status = run.status === 'success' || run.status === 'error' ? run.status
      : action.isError === undefined ? 'unknown' : action.isError ? 'error' : 'success';
    const result = run.result ?? action.output;
    if (run.ended && status === run.status && result === run.result) return state;
    run = {
      ...run, ended: true, status, result, partial: result === undefined ? run.partial : undefined,
      args: run.args ?? action.args, diff: run.diff ?? action.diff, worktree: run.worktree ?? action.worktree,
      images: run.images ?? action.images,
    };
  }
  if (earlier >= 0) return { ...state, previous: state.previous.with(earlier, run) };
  return { ...state, current: new Map(state.current).set(id, run) };
}
