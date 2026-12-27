import type { SubagentRun, SubagentWorktree, ToolArgs, ToolDiff } from '@polyforge/contract';
import type { HistoryImage, ToolEvent } from '@polyforge/contract';

// The calls a page saw live, by turn (SessionView's reducer; SessionTools.tsx lays them out with the history's).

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
  /** An isolated Pi sub-agent's worktree, named by the call's end (SubagentWorktree.tsx). */
  worktree?: SubagentWorktree;
  /** The pictures of its result the host kept (history-images.ts). */
  images?: HistoryImage[];
  /** When this page saw the call start (epoch ms); unknown for one picked up after a reconnect. */
  startedAt?: number;
  /** Where the call's first report came among this page's live messages and calls (SessionView's arrival count). */
  seq?: number;
  /**
   * Known only from a sub-agent's report, its call never seen by this page (a background one reporting after a turn the
   * page has not loaded): it has no place in the transcript, the running list shows it.
   */
  unanchored?: true;
};

export type ToolRuns = {
  turn: number;
  finished: boolean;
  /** A live stream reports a running turn, so running calls and sub-agents can still report their end. */
  live: boolean;
  previous: ToolRun[];
  current: ReadonlyMap<string, ToolRun>;
};

export const emptyToolRuns: ToolRuns = { turn: 0, finished: false, live: false, previous: [], current: new Map() };

/** `seenAt`: when the page received the event, for a call's start; `seq`: its place in the page's arrival order. */
export type ToolAction = (ToolEvent & { seenAt?: number; seq?: number }) | { type: 'turn-start' | 'turn-end' | 'stream-gap' | 'stream-running' }
  /** `before`: the arrival count when the read started; a live call that came before it and the read does not hold lies before its tail. */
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
    // The history was read again: a call of an earlier turn it does not hold lies before what the page shows (the read
    // is its tail, pi-web.ts history), and a refreshed page would not show it either — nor a call of the turn that just
    // ended, once its turn has. Only a call still running stays, to report its end.
    const kept = (run: ToolRun) => action.keys.has(run.key) || run.status === 'running' || run.agent?.status === 'running';
    const previous = state.previous.filter(kept);
    const ended = state.finished && !state.live;
    // While the turn runs, the calls that came after the read started may not be in it yet (pi-web keepStreamedMessages),
    // and one a gap left unknown may still run.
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
  // A background sub-agent reports on after its turn: its call may be one of an earlier turn's, and stays that turn's.
  const earlier = !state.current.has(id) && phase === 'agent' && toolKey ? state.previous.findLastIndex(run => run.key === toolKey) : -1;
  const existing = state.current.get(id) ?? state.previous[earlier];
  // A background sub-agent keeps reporting after its call ended. After a gap the host starts again what still runs.
  if (existing && (existing.name !== toolName || (phase === 'start' && existing.status !== 'unknown') || (existing.ended && phase !== 'end' && phase !== 'agent'))) return state;
  const initialStatus = state.finished ? 'unknown' : 'running';
  let run: ToolRun = existing ?? { key: toolKey ?? `${state.turn}:${toolCallId}`, name: toolName, status: initialStatus,
    ...(action.seq !== undefined ? { seq: action.seq } : {}), ...(phase === 'agent' ? { unanchored: true as const } : {}) };
  if (phase === 'start') {
    run = { ...run, status: initialStatus, ...(action.args ? { args: action.args } : {}) };
    // The host's start time, else when this page saw the start.
    const startedAt = action.startedAt ?? action.seenAt;
    if (startedAt !== undefined && run.startedAt === undefined) run = { ...run, startedAt };
  } else if (phase === 'update') {
    // Pi sends cumulative snapshots. A fresh update after reconnect proves the call is active again.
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
