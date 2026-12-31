import { harnessLabel, type AgentRun, type FailReason, type RunsReply, type RunState, type StartedBy } from '@polyforge/contract';
import type { Session, SessionStore } from '../store.ts';
import { sessionProject, type SessionProjectContext } from './project.ts';
import {
  countBefore, readSessionSnapshot, turnOutcome, withSince,
  type LiveRunState, type SessionChain, type SessionChains, type SessionSnapshot,
} from './records.ts';

export type DashboardSessionSource = SessionProjectContext & {
  state: string;
  store: Pick<SessionStore, 'sessions' | 'lastMessageAt'>;
  liveState(id: string): LiveRunState | undefined;
  workspaceOf(cwd: string): string | undefined;
  workspaceProjects(cwd: string): readonly string[];
  agentName(id: string): string | undefined;
  now(): number;
};

export type RunsQuery = { from?: number; to?: number; before?: number; agent?: string };

export function sessionLabel(session: Session | undefined, fallback: string): string {
  if (!session) return '已删的会话';
  return session.title ?? session.firstMessage ?? session.agent?.name ?? fallback;
}

function parentRef(starter: string, store: DashboardSessionSource['store'], chains: SessionChains): StartedBy {
  const parentId = chains.tailOf(starter);
  const title = sessionLabel(store.sessions.get(parentId), '新会话');
  return { kind: 'session', session: parentId, title };
}

function resolveStartedBy(chain: SessionChain, store: DashboardSessionSource['store'], chains: SessionChains): StartedBy {
  if (chain.head) {
    if (chain.head.timer) return { kind: 'timer', timer: chain.head.timer };
    if (chain.head.startedBy) return parentRef(chain.head.startedBy, store, chains);
    return { kind: 'user' };
  }
  const firstTurn = chain.turns[0];
  if (firstTurn?.openedBy === 'timer') return { kind: 'timer', ...(firstTurn.timer ? { timer: firstTurn.timer } : {}) };
  const starter = chain.turns.find(turn => turn.startedBy)?.startedBy;
  return starter ? parentRef(starter, store, chains) : { kind: 'user' };
}

export function resolveAgent(
  chain: SessionChain,
  source?: { agentName?(id: string): string | undefined },
): AgentRun['agent'] {
  const own = chain.tail?.agent ?? chain.head?.agent;
  if (own) return { id: own.id, name: own.name };
  const id = chain.turns.findLast(turn => turn.agent)?.agent;
  return id ? { id, name: source?.agentName?.(id) ?? id } : undefined;
}

function resolveProject(chain: SessionChain, source: DashboardSessionSource): string | undefined {
  const subject = chain.tail ?? chain.head;
  if (subject) return sessionProject(subject, source);
  const recorded = chain.turns.findLast(turn => turn.project || turn.step);
  if (!recorded) return undefined;
  return sessionProject(
    { agent: recorded.agent ? { id: recorded.agent } : undefined, project: recorded.project, step: recorded.step },
    source,
  );
}

function chainWorked(chain: SessionChain, live: LiveRunState | undefined, now: number): number | undefined {
  let total = 0;
  let counted = false;
  const lastIndex = chain.turns.length - 1;
  for (let i = 0; i < chain.turns.length; i++) {
    const turn = chain.turns[i]!;
    if (turn.end !== undefined) {
      total += Math.max(0, turn.end - turn.at);
      counted = true;
    } else if (i === lastIndex && live) {
      total += Math.max(0, now - turn.at);
      counted = true;
    }
  }
  return counted ? total : undefined;
}

function chainOutcome(chain: SessionChain, live: LiveRunState | undefined): { state?: RunState; why?: FailReason } {
  if (live) return { state: live };
  const lastTurn = chain.turns.at(-1);
  if (!lastTurn) return {};
  return turnOutcome(lastTurn, undefined, true);
}

export function buildAgentRun(chain: SessionChain, source: DashboardSessionSource, chains: SessionChains, now: number): AgentRun {
  const tail = chain.tail;
  const live = tail ? source.liveState(tail.id) : undefined;
  const lastTurn = chain.turns.at(-1);
  const at = chain.head?.createdAt ?? chain.turns[0]!.at;
  const lastTurnAt = lastTurn ? (lastTurn.end ?? lastTurn.at) : 0;
  const tailLastAt = tail ? source.store.lastMessageAt(tail) : 0;
  const liveAt = live ? now : 0;
  const last = Math.max(at, lastTurnAt, tailLastAt, liveAt);
  const agent = resolveAgent(chain, source);
  const project = resolveProject(chain, source);
  const workspace = tail ? source.workspaceOf(tail.cwd) : undefined;
  const model = chain.turns.findLast(turn => turn.model)?.model;
  const worked = chainWorked(chain, live, now);
  const outcome = chainOutcome(chain, live);

  return {
    session: chain.tailId,
    title: sessionLabel(tail, tail ? `临时开的 ${harnessLabel(tail.harness)}` : ''),
    ...(agent ? { agent } : {}),
    harness: tail?.harness ?? lastTurn!.harness,
    ...(model ? { model } : {}),
    ...(project ? { project } : {}),
    ...(workspace ? { workspace } : {}),
    by: resolveStartedBy(chain, source.store, chains),
    at,
    last,
    ...(worked !== undefined ? { worked } : {}),
    ...(outcome.state !== undefined ? { state: outcome.state } : {}),
    ...(outcome.why !== undefined ? { why: outcome.why } : {}),
    ...(!tail ? { gone: true as const } : {}),
  };
}

export function collectAgentRuns(
  source: DashboardSessionSource,
  snapshot = readSessionSnapshot(source.state, source.store),
  now = source.now(),
): { since?: number; runs: AgentRun[]; chains: SessionChains; byTail: Map<string, AgentRun> } {
  const { records, chains } = snapshot;
  const runs: AgentRun[] = [];
  const byTail = new Map<string, AgentRun>();
  for (const chain of chains.agentChains) {
    const run = buildAgentRun(chain, source, chains, now);
    runs.push(run);
    byTail.set(run.session, run);
  }
  runs.sort((a, b) => b.at - a.at);
  return withSince(records.since, { runs, chains, byTail });
}

export function dashboardRuns(source: DashboardSessionSource, query: RunsQuery = {}, snapshot?: SessionSnapshot): RunsReply {
  const { since, runs } = collectAgentRuns(source, snapshot);
  if (query.agent) {
    const filtered = runs.filter(run => run.agent?.id === query.agent);
    return withSince(since, { runs: filtered, before: {} });
  }
  const from = query.from ?? 0;
  const to = query.to ?? Number.MAX_SAFE_INTEGER;
  const inRange = runs.filter(run => run.at >= from && run.at <= to);
  const before = countBefore<AgentRun, number>(runs, query.before, to - from, (prev = 0) => prev + 1);
  return withSince(since, { runs: inRange, before });
}
