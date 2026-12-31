import type { TaskRun, TasksReply } from '@polyforge/contract';
import { sessionProject } from './project.ts';
import { buildSessionChains, readTurnRecords, turnOutcome, type LiveRunState, type RecordedTurn } from './records.ts';
import type { DashboardSessionSource } from './runs.ts';

export type DashboardTimersSource = DashboardSessionSource & {
  timerName?(timerId: string, agentId?: string): string | undefined;
};

export type TimersQuery = { from: number; to: number; before?: number };

const recentCap = 14;

function taskOutcome(turn: RecordedTurn, live: LiveRunState | undefined, isLast: boolean): Pick<TaskRun, 'state' | 'why' | 'end'> {
  const outcome = turnOutcome(turn, live, isLast);
  if (outcome.state === 'awaiting') return { state: 'waiting' };
  if (outcome.state === 'background') return { state: 'running' };
  return { state: outcome.state, ...(outcome.why ? { why: outcome.why } : {}), ...(outcome.end !== undefined ? { end: outcome.end } : {}) };
}

export function dashboardTimers(source: DashboardTimersSource, query: TimersQuery): TasksReply {
  const records = readTurnRecords(source.state);
  const chains = buildSessionChains(source.store, records);
  const lastTurnByTail = new Map<string, string>();
  for (const chain of chains.chains) {
    const last = chain.turns.at(-1);
    if (last) lastTurnByTail.set(chain.tailId, last.turn);
  }

  const all: TaskRun[] = [];
  for (const turn of records.turns) {
    if (turn.openedBy !== 'timer' || !turn.timer) continue;
    const tailId = chains.tailOf(turn.session);
    const tail = source.store.sessions.get(tailId);
    const live = tail ? source.liveState?.(tail.id) : undefined;
    const outcome = taskOutcome(turn, live, lastTurnByTail.get(tailId) === turn.turn);
    const name = source.timerName?.(turn.timer, turn.agent)
      ?? tail?.agent?.name
      ?? (turn.agent ? source.agentName?.(turn.agent) ?? turn.agent : undefined)
      ?? turn.timer;
    const project = tail ? sessionProject(tail, source) : sessionProject({ project: turn.project }, source);
    all.push({
      id: turn.turn,
      kind: 'timer',
      def: turn.timer,
      name,
      ...(project ? { project } : {}),
      at: turn.at,
      ...outcome,
      session: tailId,
    });
  }

  all.sort((a, b) => b.at - a.at);
  const runs = all.filter(item => item.at >= query.from && item.at <= query.to);
  const recent: Record<string, TaskRun[]> = {};
  for (const item of all) {
    const list = recent[item.def] ?? [];
    if (list.length < recentCap) list.push(item);
    recent[item.def] = list;
  }

  const before: Record<string, { runs: number; done: number }> = {};
  if (query.before !== undefined) {
    const beforeEnd = query.before + (query.to - query.from);
    for (const item of all) {
      if (item.at < query.before || item.at >= beforeEnd) continue;
      const key = item.project ?? '';
      const entry = before[key] ?? { runs: 0, done: 0 };
      entry.runs++;
      if (item.state === 'done') entry.done++;
      before[key] = entry;
    }
  }

  return { ...(records.since !== undefined ? { since: records.since } : {}), runs, recent, before };
}
