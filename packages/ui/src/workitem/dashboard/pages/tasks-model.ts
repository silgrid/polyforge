import type { AgentsReply, AgentTimerRow, TaskRun, TasksReply } from '@polyforge/contract';
import { weekdays } from '../../../kit/format.ts';
import type { DashboardFilter } from '../board.ts';
import { matchesProject, summarizeFailuresBy } from '../board.ts';
import { bucketCounts, bucketItems, timeBuckets, type ChartSeries } from '../charts/buckets.ts';
import { median } from '../words.ts';

const RECENT_LIMIT = 14;
const UPCOMING_LIMIT = 5;
const WORST_LIMIT = 4;

type TimerMeta = {
  name: string;
  project?: string;
  schedule: string;
  next?: number;
  paused: boolean;
  enabled: boolean;
  zone: string;
  skipText?: string;
};

export type TaskDefRow = {
  def: string;
  kind: 'workflow' | 'timer';
  name: string;
  project?: string;
  schedule: string;
  recent: TaskRun[];
  runs: number;
  done: number;
  medianMs?: number;
  slowing: boolean;
  next?: number;
  paused: boolean;
  enabled: boolean;
  zone?: string;
  skipText?: string;
  live: boolean;
};

export function timerScheduleText(timer: Pick<AgentTimerRow, 'at' | 'days' | 'every'>): string {
  if (timer.days?.length) {
    const names = [...timer.days].sort((a, b) => a - b).map(day => weekdays[day - 1]).join('、');
    return `每周${names} ${timer.at}`;
  }
  if (timer.every) return `每 ${timer.every} 小时`;
  return `每天 ${timer.at}`;
}

export function taskDurationMs(task: TaskRun, now: number): number | undefined {
  if (task.end !== undefined) return Math.max(0, task.end - task.at);
  if (task.state === 'running' || task.state === 'waiting') return Math.max(0, now - task.at);
  return undefined;
}

export function isSlowingDown(recent: readonly TaskRun[], now: number): boolean {
  const durations = recent
    .filter(run => run.state === 'done' && run.end !== undefined)
    .map(run => taskDurationMs(run, now)!);
  if (durations.length < 8) return false;
  const recentMed = median(durations.slice(-3))!;
  const earlierMed = median(durations.slice(0, -3))!;
  return earlierMed > 0 && recentMed > earlierMed * 1.5;
}

function collectTimers(agents: AgentsReply | undefined): Map<string, TimerMeta> {
  const map = new Map<string, TimerMeta>();
  if (!agents?.timers) return map;
  const names = new Map(agents.agents.map(agent => [agent.id, agent.name]));
  for (const [agentId, entry] of Object.entries(agents.timers)) {
    const agentName = names.get(agentId) ?? agentId;
    for (const timer of entry.timers) {
      map.set(timer.id, {
        name: agentName,
        project: timer.project,
        schedule: timerScheduleText(timer),
        next: timer.next,
        paused: Boolean(timer.paused),
        enabled: entry.on,
        zone: timer.zone,
        skipText: timer.last?.skipped ? (timer.last.text || '上次已跳过') : undefined,
      });
    }
  }
  return map;
}

function buildFailures(badRuns: readonly TaskRun[]) {
  const summary = summarizeFailuresBy(badRuns, run => run.why, run => ({ id: run.def, name: run.name }), { limit: WORST_LIMIT });
  return {
    total: summary.total,
    reasons: summary.reasons,
    byTask: summary.worst.map(item => ({ def: item.id, name: item.name, count: item.count, topWhy: item.topWhy })),
  };
}

function buildReworks(inRange: readonly TaskRun[]) {
  const map = new Map<string, { def: string; name: string; count: number; runs: TaskRun[] }>();
  let total = 0;
  let runCount = 0;
  for (const run of inRange) {
    const count = run.returned ?? 0;
    if (count <= 0) continue;
    total += count;
    runCount++;
    const entry = map.get(run.def) ?? { def: run.def, name: run.name, count: 0, runs: [] };
    entry.count += count;
    entry.runs.push(run);
    map.set(run.def, entry);
  }
  const rows = [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { total, runCount, rows };
}

function buildDefs(
  inRange: readonly TaskRun[],
  recentMap: Readonly<Record<string, TaskRun[]>>,
  timers: ReadonlyMap<string, TimerMeta>,
  projectFilter: string,
  now: number,
): TaskDefRow[] {
  const defIds = new Set<string>([...Object.keys(recentMap), ...timers.keys()]);
  for (const run of inRange) defIds.add(run.def);

  const defs: TaskDefRow[] = [];
  for (const def of defIds) {
    const timer = timers.get(def);
    const mine = inRange.filter(run => run.def === def);
    const recentRaw = (recentMap[def] ?? mine).filter(run => matchesProject(run.project, projectFilter));
    const sample = mine[0] ?? recentRaw[0];
    const project = timer?.project ?? sample?.project;
    if (!mine.length && !recentRaw.length && (!timer || !matchesProject(project, projectFilter))) continue;

    const recent = [...recentRaw].sort((a, b) => a.at - b.at).slice(-RECENT_LIMIT);
    const doneRuns = mine.filter(run => run.state === 'done');
    const durations = doneRuns
      .map(run => taskDurationMs(run, now))
      .filter((value): value is number => value !== undefined);
    const kind = timer ? 'timer' : (sample?.kind ?? 'workflow');

    defs.push({
      def,
      kind,
      name: sample?.name ?? timer?.name ?? def,
      project,
      schedule: timer ? timer.schedule : (kind === 'timer' ? '定时运行' : '按需运行'),
      recent,
      runs: mine.length,
      done: doneRuns.length,
      medianMs: median(durations),
      slowing: isSlowingDown(recent, now),
      next: timer?.next,
      paused: timer?.paused ?? false,
      enabled: timer?.enabled ?? true,
      zone: timer?.zone,
      skipText: timer?.skipText,
      live: mine.some(run => run.state === 'running' || run.state === 'waiting'),
    });
  }

  return defs.sort((a, b) =>
    Number(b.live) - Number(a.live)
    || b.runs - a.runs
    || (a.next ?? Number.MAX_SAFE_INTEGER) - (b.next ?? Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name));
}

export function buildTasksModel(input: {
  reply?: TasksReply;
  agents?: AgentsReply;
  filter: DashboardFilter;
  now: number;
}) {
  const { reply, agents, filter, now } = input;
  const allRuns = reply?.runs ?? [];
  const inRangeAll = allRuns.filter(run => run.at >= filter.from && run.at <= filter.to);
  const unprojectedCount = filter.project ? inRangeAll.filter(run => !run.project).length : 0;
  const inRange = inRangeAll
    .filter(run => matchesProject(run.project, filter.project))
    .sort((a, b) => b.at - a.at);
  const open = allRuns
    .filter(run => (run.state === 'running' || run.state === 'waiting') && matchesProject(run.project, filter.project))
    .sort((a, b) => b.at - a.at);

  const goodRuns = inRange.filter(run => run.state === 'done');
  const badRuns = inRange.filter(run => run.state === 'failed');
  const openInRange = inRange.filter(run => run.state === 'running' || run.state === 'waiting');

  const buckets = timeBuckets(filter.range, now);
  const keptSince = reply?.since;
  const series: ChartSeries[] = [
    { name: '做完', color: 'good', values: bucketCounts(buckets, goodRuns, run => run.at, keptSince) },
    { name: '没做成', color: 'bad', values: bucketCounts(buckets, badRuns, run => run.at, keptSince) },
    { name: '还没结束', color: 'c0', values: bucketCounts(buckets, openInRange, run => run.at, keptSince) },
  ];

  const defs = buildDefs(inRange, reply?.recent ?? {}, collectTimers(agents), filter.project, now);
  const upcoming = defs
    .filter(item => item.kind === 'timer' && item.enabled && !item.paused && item.next !== undefined)
    .sort((a, b) => a.next! - b.next!)
    .slice(0, UPCOMING_LIMIT);

  return {
    inRange,
    unprojectedCount,
    goodCount: goodRuns.length,
    buckets,
    series,
    bucketRuns: bucketItems(buckets, inRange, run => run.at),
    open,
    upcoming,
    defs,
    failures: buildFailures(badRuns),
    reworks: buildReworks(inRange),
  };
}

export type TasksModel = ReturnType<typeof buildTasksModel>;
