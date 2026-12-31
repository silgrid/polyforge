import type { AgentRun, FailReason, Harness, TurnsReply } from '@polyforge/contract';
import { harnessName } from '../../../kit/format.ts';
import type { DashboardWaitingSession } from '../board.ts';
import { isLiveRun, matchesProject, summarizeFailuresBy, turnEnd } from '../board.ts';
import { timeRange } from '../charts/buckets.ts';
import type { TimelineGroup, TimelineItem, TimelineState } from '../charts/index.ts';
import { HOUR_MS, median } from '../words.ts';

export const harnessOrder: readonly Harness[] = ['claude', 'codex', 'pi', 'antigravity'];

export type RunStateFilter = '' | 'live' | 'timer' | 'bad';

export function agentKey(run: Pick<AgentRun, 'agent' | 'harness'>): string {
  return run.agent ? run.agent.id : `adhoc:${run.harness}`;
}

export function agentLabel(run: Pick<AgentRun, 'agent' | 'harness'>): string {
  return run.agent ? run.agent.name : `临时开的 ${harnessName(run.harness)}`;
}

function byName(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN');
}

function groupHarnesses(runs: readonly AgentRun[]) {
  return harnessOrder
    .map(harness => ({ harness, runs: runs.filter(run => run.harness === harness) }))
    .filter(entry => entry.runs.length > 0);
}

function groupRunsByAgent(runs: readonly AgentRun[]) {
  const map = new Map<string, { id: string; name: string; runs: AgentRun[] }>();
  for (const run of runs) {
    const id = agentKey(run);
    const entry = map.get(id) ?? { id, name: agentLabel(run), runs: [] };
    entry.runs.push(run);
    map.set(id, entry);
  }
  return [...map.values()].sort((a, b) => b.runs.length - a.runs.length || byName(a.name, b.name));
}

export function summarizeAgents(allRuns: readonly AgentRun[], project: string) {
  const runs = allRuns.filter(run => matchesProject(run.project, project));
  const noProjectCount = project ? allRuns.filter(run => !run.project).length : 0;
  const groups = groupRunsByAgent(runs).map(entry => {
    const live = entry.runs.filter(isLiveRun).length;
    const endedWorked = entry.runs
      .filter(run => !isLiveRun(run) && run.worked !== undefined)
      .map(run => run.worked!);
    return {
      ...entry,
      live,
      medianWorked: median(endedWorked),
      onlyLive: endedWorked.length === 0 && live > 0,
      harnesses: groupHarnesses(entry.runs),
    };
  });
  return { runs, noProjectCount, groups };
}

export function summarizeFailures(runs: readonly AgentRun[]) {
  const failed = runs.filter(run => run.state === 'failed');
  return summarizeFailuresBy(
    failed,
    run => run.why,
    run => ({ id: agentKey(run), name: agentLabel(run) }),
    { includeZero: true, limit: 4, locale: 'zh-CN' },
  );
}

export function buildTimelineData(
  turnsReply: TurnsReply | undefined,
  runsInRange: readonly AgentRun[],
  project: string,
  now: number,
  waitingSessions: readonly DashboardWaitingSession[] = [],
) {
  const midnight = timeRange('today', now).from;
  const todayIds = new Set<string>();
  for (const run of [...runsInRange, ...(turnsReply?.runs ?? [])]) {
    if (run.at >= midnight && matchesProject(run.project, project)) todayIds.add(run.session);
  }

  const runsBySession = new Map<string, AgentRun>();
  for (const run of turnsReply?.runs ?? []) {
    if (matchesProject(run.project, project)) runsBySession.set(run.session, run);
  }

  const waitingAt = new Map<string, number>();
  for (const session of waitingSessions) {
    if (session.at !== undefined) waitingAt.set(session.id, session.at);
  }

  const grouped = new Map<string, { id: string; name: string; items: TimelineItem[]; sessions: Set<string> }>();
  const sessionByItemId = new Map<string, AgentRun>();
  let earliest = now - 2 * HOUR_MS;
  let hasFailed = false;
  let hasStopped = false;

  (turnsReply?.turns ?? []).forEach((turn, index) => {
    const run = runsBySession.get(turn.session);
    if (!run) return;
    const liveTurn = isLiveRun(turn);
    const endedAt = turnEnd(turn, now);
    if (endedAt <= midnight && turn.at < midnight) return;
    const state: TimelineState = turn.state === 'background' ? 'running' : turn.state;
    const awaitingNow = run.state === 'awaiting' && turn.state === 'awaiting';
    if (state === 'failed') hasFailed = true;
    if (state === 'stopped' || state === 'broken') hasStopped = true;
    earliest = Math.min(earliest, Math.max(midnight, turn.at));

    const waitAt = awaitingNow ? waitingAt.get(turn.session) : undefined;
    const workedEnd = waitAt !== undefined && waitAt >= turn.at && waitAt < now ? waitAt : undefined;
    const end = awaitingNow ? undefined : (liveTurn ? turn.end : endedAt);
    const item: TimelineItem = { id: `${turn.session}#${index}`, title: run.title, start: turn.at, end, workedEnd, state };
    sessionByItemId.set(item.id, run);
    const id = agentKey(run);
    const group = grouped.get(id) ?? { id, name: agentLabel(run), items: [], sessions: new Set() };
    group.items.push(item);
    group.sessions.add(turn.session);
    grouped.set(id, group);
  });

  const groups: TimelineGroup[] = [...grouped.values()]
    .map(({ id, name, items, sessions }) => ({ id, name, count: sessions.size, items }))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || byName(a.name, b.name));
  const from = Math.min(now, Math.max(midnight, earliest - HOUR_MS));
  return { from, groups, todayStarted: todayIds.size, hasFailed, hasStopped, sessionByItemId };
}

export function filterAgentRuns(input: {
  runs: readonly AgentRun[];
  liveTurnsRuns: readonly AgentRun[];
  project: string;
  agentOnly: boolean;
  pickedAgent: string;
  runState: RunStateFilter;
  why: FailReason | '';
}) {
  const { runs, liveTurnsRuns, project, agentOnly, pickedAgent, runState, why } = input;
  const scopedRuns = runs.filter(run => matchesProject(run.project, project));
  const merged = agentOnly
    ? [...scopedRuns].sort((a, b) => b.at - a.at)
    : [...new Map([
      ...scopedRuns.map(run => [run.session, run] as const),
      ...liveTurnsRuns.filter(run => isLiveRun(run) && matchesProject(run.project, project)).map(run => [run.session, run] as const),
    ]).values()];

  const options = groupRunsByAgent(merged).map(({ id, name }) => ({ id, name }));
  const scoped = !agentOnly && pickedAgent ? merged.filter(run => agentKey(run) === pickedAgent) : merged;
  const ordered = agentOnly
    ? scoped
    : [
      ...scoped.filter(isLiveRun).sort((a, b) => b.at - a.at),
      ...scoped.filter(run => !isLiveRun(run)).sort((a, b) => b.at - a.at),
    ];

  const live = ordered.filter(isLiveRun);
  const timer = ordered.filter(run => run.by.kind === 'timer');
  const bad = ordered.filter(run => run.state === 'failed');
  let shown = ordered;
  if (runState === 'live') shown = live;
  else if (runState === 'timer') shown = timer;
  else if (runState === 'bad') shown = why ? bad.filter(run => (run.why ?? 'other') === why) : bad;

  return { shown, counts: { all: ordered.length, live: live.length, timer: timer.length, bad: bad.length }, options };
}
