import type { AgentRun, FailReason, Harness, StartedBy, TurnsReply } from '@polyforge/contract';
import { harnessName } from '../../../kit/format.ts';
import { failReasonLabels, matchesProject, runStateLabels } from '../board.ts';
import { timeRange } from '../charts/buckets.ts';
import type { TimelineGroup, TimelineItem, TimelineState } from '../charts/index.ts';

const HOUR_MS = 3_600_000;

export const harnessOrder: readonly Harness[] = ['claude', 'codex', 'pi', 'antigravity'];
export const failReasonOrder: readonly FailReason[] = ['rate', 'quota', 'signin', 'timeout', 'other'];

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

export function starterLabel(by: StartedBy): string {
  if (by.kind === 'user') return '你';
  if (by.kind === 'timer') return '定时器';
  return by.title;
}

export function runStatusText(run: Pick<AgentRun, 'state' | 'why'>): string {
  if (!run.state) return '没记';
  if (run.state === 'failed' && run.why) return `没做成 · ${failReasonLabels[run.why]}`;
  return runStateLabels[run.state];
}

function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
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

function topFailReason(counts: ReadonlyMap<FailReason, number>): FailReason {
  let best: FailReason = 'other';
  let max = -1;
  for (const reason of failReasonOrder) {
    const count = counts.get(reason) ?? 0;
    if (count > max) {
      max = count;
      best = reason;
    }
  }
  return best;
}

export function summarizeFailures(runs: readonly AgentRun[]) {
  const failed = runs.filter(run => run.state === 'failed');
  const totals = new Map<FailReason, number>();
  const byAgent = new Map<string, { id: string; name: string; count: number; counts: Map<FailReason, number> }>();

  for (const run of failed) {
    const reason: FailReason = run.why ?? 'other';
    totals.set(reason, (totals.get(reason) ?? 0) + 1);
    const id = agentKey(run);
    const entry = byAgent.get(id) ?? { id, name: agentLabel(run), count: 0, counts: new Map() };
    entry.count++;
    entry.counts.set(reason, (entry.counts.get(reason) ?? 0) + 1);
    byAgent.set(id, entry);
  }

  const reasons = failReasonOrder
    .map(reason => ({ reason, count: totals.get(reason) ?? 0 }))
    .sort((a, b) => b.count - a.count || failReasonOrder.indexOf(a.reason) - failReasonOrder.indexOf(b.reason));

  const worstAgents = [...byAgent.values()]
    .map(entry => ({ id: entry.id, name: entry.name, count: entry.count, topReason: topFailReason(entry.counts) }))
    .sort((a, b) => b.count - a.count || byName(a.name, b.name))
    .slice(0, 4);

  return { total: failed.length, topReason: failed.length > 0 ? reasons[0]!.reason : undefined, reasons, worstAgents };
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
