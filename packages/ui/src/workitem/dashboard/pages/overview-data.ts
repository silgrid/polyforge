import type {
  AgentRun,
  DashTicket,
  Harness,
  LinksReply,
  QuotaReply,
  TaskRun,
  TasksReply,
  TicketWork,
} from '@polyforge/contract';
import { zonedDayMinute } from '../../../kit/format.ts';
import { relativeTime } from '../../../kit/session-time.ts';
import type {
  DashboardFilter,
  DashboardReads,
  DashboardWaitingAsk,
  DashboardWaitingSession,
  DrawerTicketEntry,
  HubOption,
} from '../board.ts';
import {
  failReasonLabels,
  isTicketIdle,
  matchesProject,
  parseProjectFilter,
  projectKey,
} from '../board.ts';
import {
  bucketCounts,
  bucketItems,
  timeBuckets,
  timeRange,
} from '../charts/buckets.ts';
import type { ChartSeries } from '../charts/buckets.ts';
import type { ConcurrencyItem } from '../charts/ConcurrencyChart.tsx';

const HOUR_MS = 3_600_000;

export type OverviewAlert = {
  id: string;
  head: string;
  sub: string;
  go: string;
  target: { kind: 'account'; harness: Harness } | { kind: 'task'; def: string };
};

export type MissedHub = {
  profile: string;
  name: string;
  reason: string;
  refresh?: () => void;
};

export type ConcurrencyRun = ConcurrencyItem & { run: AgentRun };

export type OverviewInput = {
  filter: DashboardFilter;
  now: number;
  hubs: readonly HubOption[];
  reads: DashboardReads;
  waitingAsks: readonly DashboardWaitingAsk[];
  waitingSessions: readonly DashboardWaitingSession[];
};

export function collectAlerts(
  quota: QuotaReply | undefined,
  tasks: TasksReply | undefined,
  now: number,
): OverviewAlert[] {
  const alerts: OverviewAlert[] = [];
  for (const account of quota?.accounts ?? []) {
    if (account.quota?.status !== 'ok') continue;
    const low = account.quota.meters.find(meter => {
      if (meter.type !== 'limit' || meter.usedPercent === undefined) return false;
      if (100 - meter.usedPercent > 10) return false;
      return !meter.resetsAt || Date.parse(meter.resetsAt) > now;
    });
    if (!low || low.type !== 'limit' || low.usedPercent === undefined) continue;
    const left = Math.max(0, Math.round(100 - low.usedPercent));
    const resetMs = low.resetsAt ? Date.parse(low.resetsAt) : Number.NaN;
    const resetNote = Number.isFinite(resetMs) ? `，${zonedDayMinute(resetMs, undefined, now)} 恢复` : '';
    alerts.push({
      id: `quota:${account.harness}:${account.account}`,
      head: `${account.name}快用完了`,
      sub: `${low.label}还剩 ${left}%${resetNote}`,
      go: '看账号',
      target: { kind: 'account', harness: account.harness },
    });
  }
  for (const [def, list] of Object.entries(tasks?.recent ?? {})) {
    const ended = list
      .filter(run => run.kind === 'timer' && run.state !== 'running' && run.state !== 'waiting')
      .sort((a, b) => b.at - a.at);
    let streak = 0;
    while (streak < ended.length && ended[streak]!.state === 'failed') streak++;
    if (streak < 3) continue;
    const latest = ended[0]!;
    const why = latest.why ? `，${failReasonLabels[latest.why]}` : '';
    alerts.push({
      id: `timer:${def}`,
      head: `${latest.name}连着 ${streak} 次没做成`,
      sub: `最近一次 ${relativeTime(latest.at, now, 'page')}${why}`,
      go: '看任务',
      target: { kind: 'task', def },
    });
  }
  return alerts;
}

export function openTicketsAt(tickets: readonly DashTicket[], at: number): number {
  let count = 0;
  for (const ticket of tickets) {
    if (ticket.started !== undefined && ticket.started <= at && (ticket.closed === undefined || ticket.closed > at)) {
      count++;
    }
  }
  return count;
}

function sumBefore(
  before: Readonly<Record<string, number>> | undefined,
  projectFilter: string,
  profile?: string,
): number {
  let total = 0;
  for (const [key, value] of Object.entries(before ?? {})) {
    const full = profile ? projectKey(profile, key) : (key || undefined);
    if (matchesProject(full, projectFilter)) total += value;
  }
  return total;
}

function collectMissedHubs(
  hubs: readonly HubOption[],
  reads: DashboardReads,
  projectFilter: string,
): { missedHubs: MissedHub[]; ticketsGone: boolean } {
  const parsed = parseProjectFilter(projectFilter);
  const relevant = parsed.kind === 'all' ? hubs : hubs.filter(hub => hub.profile === parsed.profile);
  const missedHubs: MissedHub[] = [];
  for (const hub of relevant) {
    const slice = reads.tickets.find(item => item.profile === hub.profile);
    if (slice?.error) {
      missedHubs.push({ profile: hub.profile, name: hub.name, reason: '没读到', refresh: slice.refresh });
    } else if (slice?.value?.issue?.reason === 'old') {
      missedHubs.push({ profile: hub.profile, name: hub.name, reason: '还没升级', refresh: slice.refresh });
    } else if (slice?.value?.issue) {
      missedHubs.push({ profile: hub.profile, name: hub.name, reason: '没读到', refresh: slice.refresh });
    } else if (!slice && hub.problem) {
      missedHubs.push({ profile: hub.profile, name: hub.name, reason: hub.problem });
    }
  }
  return { missedHubs, ticketsGone: relevant.length > 0 && missedHubs.length === relevant.length };
}

function collectTicketEntries(reads: DashboardReads, projectFilter: string) {
  const workByKey = new Map<string, TicketWork>();
  for (const item of reads.work.value?.work ?? []) {
    workByKey.set(`${item.hub}/${item.wi}`, item);
  }
  const entries: DrawerTicketEntry[] = [];
  let doneBefore = 0;
  for (const slice of reads.tickets) {
    doneBefore += sumBefore(slice.value?.before, projectFilter, slice.profile);
    for (const ticket of slice.value?.tickets ?? []) {
      if (!matchesProject(projectKey(slice.profile, ticket.project), projectFilter)) continue;
      entries.push({
        hub: slice.profile,
        ticket,
        work: workByKey.get(`${slice.profile}/${ticket.id}`),
        people: slice.value?.people,
      });
    }
  }
  return { entries, doneBefore };
}

function collectLiveRuns(reads: DashboardReads, projectFilter: string): AgentRun[] {
  const bySession = new Map<string, AgentRun>();
  const sources = [...(reads.runs.value?.runs ?? []), ...(reads.turns.value?.runs ?? [])];
  for (const run of sources) {
    if (!matchesProject(run.project, projectFilter)) continue;
    if (run.state !== 'running' && run.state !== 'awaiting' && run.state !== 'background') continue;
    if (!bySession.has(run.session)) bySession.set(run.session, run);
  }
  return [...bySession.values()].sort(
    (a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.at - a.at,
  );
}

function buildConcurrency(reads: DashboardReads, projectFilter: string, todayFrom: number, now: number) {
  const turnRuns = new Map<string, AgentRun>();
  for (const run of reads.turns.value?.runs ?? []) {
    if (matchesProject(run.project, projectFilter)) turnRuns.set(run.session, run);
  }
  const concurrencyRuns: ConcurrencyRun[] = [];
  for (const turn of reads.turns.value?.turns ?? []) {
    const run = turnRuns.get(turn.session);
    if (!run) continue;
    const end = Math.min(now, turn.end ?? now);
    if (end <= todayFrom || turn.at > now) continue;
    concurrencyRuns.push({ id: turn.session, start: Math.max(todayFrom, turn.at), end, run });
  }
  const earliest = Math.min(now - 2 * HOUR_MS, ...concurrencyRuns.map(item => item.start));
  return { concurrencyFrom: Math.max(todayFrom, earliest - HOUR_MS), concurrencyRuns };
}

export function buildOverviewModel({
  filter,
  now,
  hubs,
  reads,
  waitingAsks,
  waitingSessions,
}: OverviewInput) {
  const buckets = timeBuckets(filter.range, now);
  const alerts = collectAlerts(reads.quota.value, reads.tasks.value, now);
  const { missedHubs, ticketsGone } = collectMissedHubs(hubs, reads, filter.project);
  const { entries, doneBefore } = collectTicketEntries(reads, filter.project);

  const doneTickets = entries.filter(
    e => e.ticket.at === 'done' && e.ticket.closed !== undefined && e.ticket.closed >= filter.from && e.ticket.closed <= filter.to,
  );
  const movedAt = (e: DrawerTicketEntry) => Math.max(e.ticket.moved, e.work?.moved ?? 0);
  const activeTickets = entries
    .filter(e => e.ticket.at === 'doing' || e.ticket.at === 'waiting')
    .sort((a, b) =>
      Number(isTicketIdle(movedAt(b), b.ticket.at, now)) - Number(isTicketIdle(movedAt(a), a.ticket.at, now))
      || (b.ticket.started ?? b.ticket.created) - (a.ticket.started ?? a.ticket.created),
    );
  const queuedTickets = entries
    .filter(e => e.ticket.at === 'queued')
    .sort((a, b) => b.ticket.created - a.ticket.created);

  const allTickets = entries.map(e => e.ticket);
  const activeBefore = openTicketsAt(allTickets, filter.beforeTo);
  const activeSpark = buckets.map(bucket => openTicketsAt(allTickets, Math.min(bucket.to, now)));
  const doneSpark = bucketCounts(buckets, doneTickets, e => e.ticket.closed).map(n => n ?? 0);

  const runs = (reads.runs.value?.runs ?? []).filter(run => matchesProject(run.project, filter.project));
  const runsBefore = sumBefore(reads.runs.value?.before, filter.project);
  const runsSpark = bucketCounts(buckets, runs, run => run.at).map(n => n ?? 0);

  const filteredAsks = waitingAsks
    .filter(ask => matchesProject(projectKey(ask.profile, ask.project), filter.project))
    .sort((a, b) => (a.at ?? now) - (b.at ?? now));
  const filteredSessions = waitingSessions
    .filter(item => matchesProject(item.project, filter.project))
    .sort((a, b) => (a.at ?? now) - (b.at ?? now));
  const waitTimes = [...filteredAsks, ...filteredSessions]
    .map(item => item.at)
    .filter((at): at is number => at !== undefined);
  const oldestWaitMs = waitTimes.length > 0 ? Math.max(0, now - Math.min(...waitTimes)) : undefined;

  const todayFrom = timeRange('today', now).from;
  const todayGraph: LinksReply = {
    nodes: reads.links.value?.nodes ?? [],
    starts: (reads.links.value?.starts ?? []).filter(
      start => matchesProject(start.project, filter.project) && (start.live || start.at >= todayFrom),
    ),
    letters: [],
  };

  const liveRuns = collectLiveRuns(reads, filter.project);
  const runningCount = liveRuns.filter(run => run.state === 'running').length;

  const doneTasks = (reads.tasks.value?.runs ?? []).filter(
    task => matchesProject(task.project, filter.project) && task.state === 'done' && task.end !== undefined && task.end >= filter.from && task.end <= filter.to,
  );
  const tasksSince = reads.tasks.value?.since;
  const doneSeries: ChartSeries[] = [
    { name: '票', color: 'c1', values: bucketCounts(buckets, doneTickets, e => e.ticket.closed) },
    { name: '任务', color: 'c3', values: bucketCounts(buckets, doneTasks, task => task.end, tasksSince) },
  ];
  const doneTicketBuckets = bucketItems(buckets, doneTickets, e => e.ticket.closed);
  const doneTaskBuckets = bucketItems(buckets, doneTasks, task => task.end);
  const { concurrencyFrom, concurrencyRuns } = buildConcurrency(reads, filter.project, todayFrom, now);

  return {
    buckets,
    alerts,
    missedHubs,
    ticketsGone,
    doneTickets,
    doneBefore,
    doneSpark,
    activeTickets,
    queuedTickets,
    activeBefore,
    activeSpark,
    runs,
    runsBefore,
    runsSpark,
    runsSince: reads.runs.value?.since,
    waitingAsks: filteredAsks,
    waitingSessions: filteredSessions,
    waitingTotal: filteredAsks.length + filteredSessions.length,
    oldestWaitMs,
    todayGraph,
    liveRuns,
    runningCount,
    doneTasks,
    tasksSince,
    doneSeries,
    doneTicketBuckets,
    doneTaskBuckets,
    concurrencyFrom,
    concurrencyRuns,
  };
}

export type OverviewModel = ReturnType<typeof buildOverviewModel>;
