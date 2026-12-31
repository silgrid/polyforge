import type { AgentRun, FailReason, Harness, TurnsReply } from '@polyforge/contract';
import { harnessName } from '../../../kit/format.ts';
import { matchesProject, summarizeFailuresBy } from '../board.ts';
import { timeRange } from '../charts/buckets.ts';
import type { TimelineGroup, TimelineItem, TimelineState } from '../charts/index.ts';
import { HOUR_MS, median } from '../words.ts';

export { runStatusText } from '../board.ts';
export { starterLabel } from '../words.ts';

export const harnessOrder: readonly Harness[] = ['claude', 'codex', 'pi', 'antigravity'];

export type RunStateFilter = '' | 'live' | 'timer' | 'bad';

export function isLiveRun(run: Pick<AgentRun, 'state'>): boolean {
  return run.state === 'running' || run.state === 'awaiting' || run.state === 'background';
}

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
  const byHarness = new Map<Harness, AgentRun[]>();
  for (const run of runs) {
    const list = byHarness.get(run.harness) ?? [];
    list.push(run);
    byHarness.set(run.harness, list);
  }
  const keys = [...harnessOrder, ...[...byHarness.keys()].filter(h => !harnessOrder.includes(h))];
  return keys.flatMap(harness => {
    const list = byHarness.get(harness);
    return list?.length ? [{ harness, runs: list }] : [];
  });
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
  const summary = summarizeFailuresBy(
    failed,
    run => run.why,
    run => ({ id: agentKey(run), name: agentLabel(run) }),
    { includeZero: true, limit: 4, locale: 'zh-CN' },
  );
  return {
    total: summary.total,
    topReason: summary.topWhy,
    reasons: summary.reasons.map(item => ({ reason: item.why, count: item.count })),
    worstAgents: summary.worst.map(item => ({ id: item.id, name: item.name, count: item.count, topReason: item.topWhy })),
  };
}

export function buildTimelineData(
  turnsReply: TurnsReply | undefined,
  runsInRange: readonly AgentRun[],
  project: string,
  now: number,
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

  const grouped = new Map<string, TimelineGroup>();
  const sessionByItemId = new Map<string, AgentRun>();
  let earliest = now - 2 * HOUR_MS;
  let hasFailed = false;
  let hasStopped = false;

  (turnsReply?.turns ?? []).forEach((turn, index) => {
    const run = runsBySession.get(turn.session);
    if (!run) return;
    const liveTurn = isLiveRun(turn);
    const turnEnd = turn.end ?? (liveTurn ? now : turn.at);
    if (turnEnd <= midnight && turn.at < midnight) return;
    const state: TimelineState = turn.state === 'background' ? 'running' : turn.state;
    const awaitingNow = run.state === 'awaiting' && turn.state === 'awaiting';
    if (state === 'failed') hasFailed = true;
    if (state === 'stopped' || state === 'broken') hasStopped = true;
    earliest = Math.min(earliest, Math.max(midnight, turn.at));

    const item: TimelineItem = {
      id: `${turn.session}#${index}`,
      title: run.title,
      start: turn.at,
      end: awaitingNow ? undefined : (liveTurn ? turn.end : turnEnd),
      workedEnd: awaitingNow ? turn.end : undefined,
      state,
    };
    sessionByItemId.set(item.id, run);
    const id = agentKey(run);
    const group = grouped.get(id) ?? { id, name: agentLabel(run), items: [] };
    (group.items as TimelineItem[]).push(item);
    grouped.set(id, group);
  });

  const groups = [...grouped.values()].sort((a, b) => b.items.length - a.items.length || byName(a.name, b.name));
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
  const merged = agentOnly
    ? [...runs].sort((a, b) => b.at - a.at)
    : [...new Map([
      ...runs.filter(run => matchesProject(run.project, project)).map(run => [run.session, run] as const),
      ...liveTurnsRuns.filter(run => isLiveRun(run) && matchesProject(run.project, project)).map(run => [run.session, run] as const),
    ]).values()];

  const options = groupRunsByAgent(merged).map(({ id, name }) => ({ id, name }));
  const scoped = !agentOnly && pickedAgent ? merged.filter(run => agentKey(run) === pickedAgent) : merged;
  const base = agentOnly
    ? scoped
    : [
      ...scoped.filter(isLiveRun).sort((a, b) => b.at - a.at),
      ...scoped.filter(run => !isLiveRun(run)).sort((a, b) => b.at - a.at),
    ];

  const live = base.filter(isLiveRun);
  const timer = base.filter(run => run.by.kind === 'timer');
  const bad = base.filter(run => run.state === 'failed');
  const shown = runState === 'live' ? live
    : runState === 'timer' ? timer
      : runState === 'bad' ? (why ? bad.filter(run => (run.why ?? 'other') === why) : bad)
        : base;

  return { base, shown, counts: { all: base.length, live: live.length, timer: timer.length, bad: bad.length }, options };
}
