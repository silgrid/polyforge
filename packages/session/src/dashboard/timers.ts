import type { TaskRun, TasksReply } from '@polyforge/contract';
import type { Session } from '../store.ts';
import { sessionProject } from './project.ts';
import {
  countBefore, readSessionSnapshot, turnOutcome, withSince,
  type LiveRunState, type RecordedTurn, type SessionSnapshot,
} from './records.ts';
import type { DashboardSessionSource } from './runs.ts';

export type DashboardTimersSource = DashboardSessionSource & {
  timerName(timerId: string, agentId?: string): string | undefined;
};

export type TimersQuery = { from: number; to: number; before?: number };

const recentCap = 14;

function taskOutcome(turn: RecordedTurn, live: LiveRunState | undefined, isLast: boolean): Pick<TaskRun, 'state' | 'why' | 'end'> {
  const outcome = turnOutcome(turn, live, isLast);
  if (outcome.state === 'awaiting') return { state: 'waiting' };
  if (outcome.state === 'background') return { state: 'running' };
  return {
    state: outcome.state,
    ...(outcome.why ? { why: outcome.why } : {}),
    ...(outcome.end !== undefined ? { end: outcome.end } : {}),
  };
}

function timerDisplayName(source: DashboardTimersSource, turn: RecordedTurn, tail: Session | undefined): string {
  const named = source.timerName(turn.timer!, turn.agent);
  if (named) return named;
  if (tail?.agent?.name) return tail.agent.name;
  if (turn.agent) return source.agentName(turn.agent) ?? turn.agent;
  return turn.timer!;
}

export function dashboardTimers(
  source: DashboardTimersSource,
  query: TimersQuery,
  snapshot = readSessionSnapshot(source.state, source.store),
): TasksReply {
  const { records, chains } = snapshot;
  const all: TaskRun[] = [];
  for (const turn of records.turns) {
    if (turn.openedBy !== 'timer' || !turn.timer) continue;
    const tailId = chains.tailOf(turn.session);
    const tail = source.store.sessions.get(tailId);
    const live = tail ? source.liveState(tail.id) : undefined;
    const lastTurn = chains.byTail.get(tailId)?.turns.at(-1);
    const outcome = taskOutcome(turn, live, lastTurn?.turn === turn.turn);
    const project = tail
      ? sessionProject(tail, source)
      : sessionProject({ project: turn.project }, source);
    all.push({
      id: turn.turn,
      kind: 'timer',
      def: turn.timer,
      name: timerDisplayName(source, turn, tail),
      ...(project ? { project } : {}),
      at: turn.at,
      ...outcome,
      session: tailId,
    });
  }

  all.sort((a, b) => b.at - a.at);
  const runs = all.filter(item => item.state === 'running' || item.state === 'waiting' || (item.at >= query.from && item.at <= query.to));
  const recent: Record<string, TaskRun[]> = {};
  for (const item of all) {
    const list = recent[item.def] ?? [];
    if (list.length < recentCap) list.push(item);
    recent[item.def] = list;
  }

  const before = countBefore<TaskRun, { runs: number; done: number }>(all, query.before, query.to - query.from, (prev, item) => ({
    runs: (prev?.runs ?? 0) + 1,
    done: (prev?.done ?? 0) + (item.state === 'done' ? 1 : 0),
  }));

  return withSince(records.since, { runs, recent, before });
}
