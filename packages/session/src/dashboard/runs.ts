import {
  harnessLabel,
  type AgentRun,
  type FailReason,
  type ModelRef,
  type RunsReply,
  type RunState,
  type StartedBy,
} from '@polyforge/contract';
import type { Session, SessionStore } from '../store.ts';
import { sessionProject, type SessionProjectContext } from './project.ts';
import {
  buildSessionChains,
  isAgentRunChain,
  readTurnRecords,
  turnOutcome,
  type LiveRunState,
  type SessionChain,
  type SessionChains,
} from './records.ts';

export type DashboardSessionSource = SessionProjectContext & {
  state: string;
  store: Pick<SessionStore, 'sessions' | 'lastMessageAt' | 'replyModel'>;
  liveState?(id: string): LiveRunState | undefined;
  workspaceOf?(cwd: string): string | undefined;
  agentName?(id: string): string | undefined;
  now?(): number;
};

export type RunsQuery = { from?: number; to?: number; before?: number; agent?: string };

const formatModel = (ref: ModelRef | undefined) => (ref ? (ref.provider ? `${ref.provider}/${ref.id}` : ref.id) : undefined);

function resolveStartedBy(chain: SessionChain, store: DashboardSessionSource['store'], chains: SessionChains): StartedBy {
  const firstTurn = chain.turns[0];
  const timer = chain.head?.timer ?? (firstTurn?.openedBy === 'timer' ? firstTurn.timer : undefined);
  if (timer || firstTurn?.openedBy === 'timer') {
    return { kind: 'timer', ...(timer ? { timer } : {}) };
  }
  const starter = chain.head?.startedBy ?? chain.turns.find(turn => turn.startedBy)?.startedBy;
  if (starter) {
    const parentId = chains.tailOf(starter);
    const parent = store.sessions.get(parentId);
    const title = parent ? (parent.title ?? parent.firstMessage ?? parent.agent?.name ?? '新会话') : '已删的会话';
    return { kind: 'session', session: parentId, title };
  }
  return { kind: 'user' };
}

function resolveAgent(chain: SessionChain, agentName?: (id: string) => string | undefined): AgentRun['agent'] {
  const own = chain.tail?.agent ?? chain.head?.agent;
  if (own) return { id: own.id, name: own.name };
  const id = [...chain.turns].reverse().find(turn => turn.agent)?.agent;
  return id ? { id, name: agentName?.(id) ?? id } : undefined;
}

function resolveProject(chain: SessionChain, source: DashboardSessionSource): string | undefined {
  const subject = chain.tail ?? chain.head;
  if (subject) return sessionProject(subject, source);
  const recorded = [...chain.turns].reverse().find(turn => turn.project || turn.step);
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
    if (turn.end !== undefined && turn.how) {
      total += Math.max(0, turn.end - turn.at);
      counted = true;
    } else if (i === lastIndex && live) {
      total += Math.max(0, now - turn.at);
      counted = true;
    }
  }
  return counted ? total : undefined;
}

function buildAgentRun(chain: SessionChain, source: DashboardSessionSource, chains: SessionChains, now: number): AgentRun {
  const tail = chain.tail;
  const live = tail ? source.liveState?.(tail.id) : undefined;
  const lastTurn = chain.turns.at(-1);
  const at = chain.head?.createdAt ?? chain.turns[0]!.at;
  const last = Math.max(at, lastTurn ? (lastTurn.end ?? lastTurn.at) : 0, tail ? source.store.lastMessageAt(tail) : 0, live ? now : 0);
  const agent = resolveAgent(chain, source.agentName);
  const project = resolveProject(chain, source);
  const workspace = tail ? source.workspaceOf?.(tail.cwd) : undefined;
  const model = [...chain.turns].reverse().find(turn => turn.model)?.model
    ?? (tail ? formatModel(source.store.replyModel(tail.id) ?? tail.requested?.model) : undefined);
  const worked = chainWorked(chain, live, now);
  const outcome: { state?: RunState; why?: FailReason } = live
    ? { state: live }
    : lastTurn ? turnOutcome(lastTurn, undefined, true) : {};
  const title = tail
    ? (tail.title ?? tail.firstMessage ?? tail.agent?.name ?? `临时开的 ${harnessLabel(tail.harness)}`)
    : '已删的会话';

  return {
    session: chain.tailId,
    title,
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
  records = readTurnRecords(source.state),
  chains = buildSessionChains(source.store, records),
): { since?: number; runs: AgentRun[]; chains: SessionChains; byTail: Map<string, AgentRun> } {
  const now = source.now?.() ?? Date.now();
  const runs: AgentRun[] = [];
  const byTail = new Map<string, AgentRun>();
  for (const chain of chains.chains) {
    if (!isAgentRunChain(chain)) continue;
    const run = buildAgentRun(chain, source, chains, now);
    runs.push(run);
    byTail.set(run.session, run);
  }
  runs.sort((a, b) => b.at - a.at);
  return { ...(records.since !== undefined ? { since: records.since } : {}), runs, chains, byTail };
}

export function dashboardRuns(source: DashboardSessionSource, query: RunsQuery = {}): RunsReply {
  const { since, runs } = collectAgentRuns(source);
  if (query.agent) {
    return { ...(since !== undefined ? { since } : {}), runs: runs.filter(run => run.agent?.id === query.agent), before: {} };
  }
  const from = query.from ?? 0;
  const to = query.to ?? Number.MAX_SAFE_INTEGER;
  const inRange = runs.filter(run => run.at >= from && run.at <= to);
  const before: Record<string, number> = {};
  if (query.before !== undefined) {
    const beforeEnd = query.before + (to - from);
    for (const run of runs) {
      if (run.at < query.before || run.at >= beforeEnd) continue;
      const key = run.project ?? '';
      before[key] = (before[key] ?? 0) + 1;
    }
  }
  return { ...(since !== undefined ? { since } : {}), runs: inRange, before };
}
