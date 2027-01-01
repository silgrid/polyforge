import { harnessLabel, type AgentRun, type FailReason, type Harness, type RunsReply, type RunState, type StartedBy } from '@polyforge/contract';
import type { Session, SessionStore } from '../store.ts';
import { chainProject, sessionProject, type SessionProjectContext } from './project.ts';
import {
  buildSessionChains, countBefore, readSessionSnapshot, turnOutcome, withSince,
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

function placedLabel(session: Session | undefined, context: SessionProjectContext, fallback: string): string {
  if (session?.dispatch !== 'step') return sessionLabel(session, fallback);
  const place = context.stepOf?.(session.id);
  return place?.run && place.step ? `${place.run} · ${place.step}` : '工作流步骤';
}

export function sessionSummary(
  session: Session | undefined,
  context: SessionProjectContext,
): { title?: string; harness: Harness; project?: string } | undefined {
  if (!session) return undefined;
  const title = placedLabel(session, context, '');
  const project = sessionProject(session, context);
  return {
    ...(title && { title }),
    harness: session.harness,
    ...(project && { project }),
  };
}

function parentRef(starter: string, source: DashboardSessionSource, chains: SessionChains): StartedBy {
  const parentId = chains.tailOf(starter);
  const title = placedLabel(source.store.sessions.get(parentId), source, '新会话');
  return { kind: 'session', session: parentId, title };
}

function resolveStartedBy(chain: SessionChain, source: DashboardSessionSource, chains: SessionChains): StartedBy {
  if (chain.head) {
    if (chain.head.event) return { kind: 'event', listener: chain.head.event };
    if (chain.head.timer) return { kind: 'timer', timer: chain.head.timer };
    if (chain.head.startedBy) return parentRef(chain.head.startedBy, source, chains);
    return { kind: 'user' };
  }
  const firstTurn = chain.turns[0];
  if (firstTurn?.openedBy === 'event') return { kind: 'event', ...(firstTurn.event ? { listener: firstTurn.event } : {}) };
  if (firstTurn?.openedBy === 'timer') return { kind: 'timer', ...(firstTurn.timer ? { timer: firstTurn.timer } : {}) };
  const starter = chain.turns.find(turn => turn.startedBy)?.startedBy;
  return starter ? parentRef(starter, source, chains) : { kind: 'user' };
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
  const project = chainProject(chain, source);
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
    by: resolveStartedBy(chain, source, chains),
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

export type AgentStartMeta = {
  started_at: string;
  starter: string;
  agent?: string;
  project?: string;
};

export function agentStartMeta(
  store: Pick<SessionStore, 'sessions' | 'heir'>,
  profile: string,
  workspaceProjects: (cwd: string) => readonly string[],
): (session: Session) => AgentStartMeta | undefined {
  const { agentChains } = buildSessionChains(store, { turns: [], bySession: new Map(), links: [] });
  const agentHeads = new Set(agentChains.map(chain => chain.headId));
  return session => {
    if (!agentHeads.has(session.id)) return undefined;
    const resolved = sessionProject(session, { workspaceProjects });
    if (resolved && !resolved.startsWith(`${profile}/`)) return undefined;
    const starter = session.timer || session.event
      ? 'timer'
      : session.startedBy
        ? `agent:${store.heir(session.startedBy)}`
        : 'user';
    const agent = session.agent?.name;
    return {
      started_at: new Date(session.createdAt).toISOString(),
      starter,
      ...(agent && { agent }),
      ...(resolved && { project: resolved.slice(profile.length + 1) }),
    };
  };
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
