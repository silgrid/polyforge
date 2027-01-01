import type { DashTicket, TicketWork } from '@polyforge/contract';
import type {
  DashboardFilter,
  DashboardReads,
  DashboardWaitingAsk,
  DrawerTicketEntry,
  HubOption,
  HubProblem,
  HubTicketsSlice,
} from '../board.ts';
import {
  collectHubProblems, hasWaitingAsk, hubsUnread, isDoneInRange, matchesProject, parseProjectFilter,
  projectDisplay, projectKey, stepMeta, uniqueAgents, waitingAskKeys,
} from '../board.ts';
import { bucketItems, timeBuckets, type TimeBucket } from '../charts/buckets.ts';
import { closedTicketSpanMs, HOUR_MS, median } from '../words.ts';

const SPAN_DEFS = [
  { label: '0–2时', title: '用了 0–2 小时', min: 0, max: 2 * HOUR_MS },
  { label: '2–4时', title: '用了 2–4 小时', min: 2 * HOUR_MS, max: 4 * HOUR_MS },
  { label: '4–8时', title: '用了 4–8 小时', min: 4 * HOUR_MS, max: 8 * HOUR_MS },
  { label: '8–24时', title: '用了 8–24 小时', min: 8 * HOUR_MS, max: 24 * HOUR_MS },
  { label: '1–2 天', title: '用了 1–2 天', min: 24 * HOUR_MS, max: 48 * HOUR_MS },
  { label: '2 天+', title: '用了 2 天以上', min: 48 * HOUR_MS, max: Number.POSITIVE_INFINITY },
] as const;

export type TicketFocus = 'done' | 'doing' | 'waiting' | 'queued';
export type TicketStateFilter = '' | TicketFocus;

export const stateLabels: Readonly<Record<TicketFocus, string>> = {
  done: '已完成',
  doing: '进行中',
  waiting: '待答复',
  queued: '排队中',
};

export function parseTicketFocus(value: string | undefined): TicketFocus | undefined {
  if (value === 'done' || value === 'doing' || value === 'waiting' || value === 'queued') return value;
  return undefined;
}

export type TicketRow = DrawerTicketEntry & {
  effectiveAt: DashTicket['at'];
  idleDays: number;
  ownerName: string;
  placeName: string;
  agents: { name: string; live: boolean }[];
  stepText: string;
  stepTone?: 'wait' | 'idle';
  hasTrack: boolean;
  sessionLane: boolean;
};

export type TicketsSummary = {
  buckets: TimeBucket[];
  done: TicketRow[];
  doing: TicketRow[];
  waiting: TicketRow[];
  queued: TicketRow[];
  stateAll: TicketRow[];
  listAll: TicketRow[];
  madeGroups: TicketRow[][];
  doneGroups: TicketRow[][];
  madeTotal: number;
  spanBuckets: { label: string; title: string; tickets: TicketRow[] }[];
  medianTookMs: number | null;
  noStartCount: number;
  projects: { key: string; name: string; count: number | null; done: number; open: number; tickets: TicketRow[] }[];
  mains: { session: string; title: string; owner: string; tickets: TicketRow[] }[];
  missedHubs: HubProblem[];
  loading: boolean;
};

function stateRank(row: TicketRow): number {
  if (row.idleDays > 0) return 0.5;
  const order: Partial<Record<DashTicket['at'], number>> = {
    waiting: 0,
    doing: 1,
    queued: 2,
    done: 3,
    failed: 4,
    canceled: 5,
  };
  return order[row.effectiveAt] ?? 6;
}

function sortRows(rows: readonly TicketRow[]): TicketRow[] {
  return [...rows].sort((a, b) => {
    const rankDiff = stateRank(a) - stateRank(b);
    if (rankDiff !== 0) return rankDiff;
    const bAt = b.ticket.closed ?? b.ticket.started ?? b.ticket.created;
    const aAt = a.ticket.closed ?? a.ticket.started ?? a.ticket.created;
    return bAt - aAt;
  });
}

type TicketLookups = {
  workMap: ReadonlyMap<string, TicketWork>;
  askSet: ReadonlySet<string>;
  missedSet: ReadonlySet<string>;
};

type TicketsContext = {
  hubs: readonly HubOption[];
  filter: DashboardFilter;
  now: number;
};

function buildTicketRows(
  slices: readonly HubTicketsSlice[],
  lookups: TicketLookups,
  context: TicketsContext,
): TicketRow[] {
  const { workMap, askSet, missedSet } = lookups;
  const { hubs, filter, now } = context;
  const rows: TicketRow[] = [];
  for (const slice of slices) {
    if (!slice.value || slice.value.issue || missedSet.has(slice.profile)) continue;
    for (const ticket of slice.value.tickets) {
      const key = projectKey(slice.profile, ticket.project);
      if (!matchesProject(key, filter.project)) continue;
      const work = workMap.get(`${slice.profile}/${ticket.id}`);
      const entry: DrawerTicketEntry = { hub: slice.profile, ticket, work, people: slice.value.people, me: slice.value.me };
      const meta = stepMeta(entry, now, hasWaitingAsk(askSet, slice.profile, ticket));
      const ownerName = ticket.owner ? (slice.value.people[ticket.owner] ?? ticket.owner) : '—';
      const sessionLane = ticket.lane === 'session';
      rows.push({
        ...entry,
        ...meta,
        ownerName,
        placeName: projectDisplay(key, hubs),
        agents: uniqueAgents(work),
        hasTrack: !sessionLane && Boolean(work?.steps?.length),
        sessionLane,
      });
    }
  }
  return rows;
}

function buildProjectRanks(
  relevantHubs: readonly HubOption[],
  stateAll: readonly TicketRow[],
  missedSet: ReadonlySet<string>,
  filter: DashboardFilter,
  hubs: readonly HubOption[],
): TicketsSummary['projects'] {
  const seen = new Set<string>();
  const list: TicketsSummary['projects'] = [];
  for (const hub of relevantHubs) {
    const names = new Set(hub.projects);
    for (const row of stateAll) {
      if (row.hub === hub.profile) names.add(row.ticket.project);
    }
    for (const project of names) {
      const key = projectKey(hub.profile, project);
      if (seen.has(key) || !matchesProject(key, filter.project)) continue;
      seen.add(key);
      const name = projectDisplay(key, hubs);
      if (missedSet.has(hub.profile)) {
        list.push({ key, name, count: null, done: 0, open: 0, tickets: [] });
        continue;
      }
      const tickets = stateAll.filter(row => row.hub === hub.profile && row.ticket.project === project);
      const done = tickets.filter(row => row.effectiveAt === 'done').length;
      list.push({ key, name, count: tickets.length, done, open: tickets.length - done, tickets });
    }
  }
  return list.sort((a, b) => (b.count ?? -1) - (a.count ?? -1));
}

function buildMainRanks(stateAll: readonly TicketRow[]): TicketsSummary['mains'] {
  const groups = new Map<string, TicketsSummary['mains'][number]>();
  for (const row of stateAll) {
    const main = row.work?.main;
    if (!main) continue;
    const item = groups.get(main.session) ?? { session: main.session, title: main.title, owner: row.ownerName, tickets: [] };
    item.tickets.push(row);
    groups.set(main.session, item);
  }
  return [...groups.values()].sort((a, b) => b.tickets.length - a.tickets.length).slice(0, 4);
}

function buildSpanBuckets(done: readonly TicketRow[]) {
  const measured: { row: TicketRow; span: number }[] = [];
  for (const row of done) {
    const span = closedTicketSpanMs(row.ticket);
    if (span !== undefined) measured.push({ row, span });
  }
  const spanBuckets = SPAN_DEFS.map(def => ({
    label: def.label,
    title: def.title,
    tickets: measured
      .filter(item => item.span >= def.min && item.span < def.max)
      .map(item => item.row),
  }));
  const medianTookMs = median(measured.map(item => item.span)) ?? null;
  return { spanBuckets, medianTookMs, noStartCount: done.length - measured.length };
}

export function buildTicketsSummary(input: {
  filter: DashboardFilter;
  now: number;
  hubs: readonly HubOption[];
  reads: Pick<DashboardReads, 'tickets' | 'work'>;
  waitingAsks: readonly DashboardWaitingAsk[];
}): TicketsSummary {
  const { filter, now, hubs, reads, waitingAsks } = input;
  const parsed = parseProjectFilter(filter.project);
  const relevantHubs = hubs.filter(hub => filter.scope === 'team'
    ? !hub.builtin && hub.profile === filter.hub
    : parsed.kind === 'all' || parsed.profile === hub.profile);
  const missedHubs = collectHubProblems(relevantHubs, reads.tickets);
  const missedSet = new Set(missedHubs.map(item => item.profile));
  const workMap = new Map<string, TicketWork>(
    (reads.work.value?.work ?? []).map(item => [`${item.hub}/${item.wi}`, item]),
  );
  const allRows = buildTicketRows(
    reads.tickets,
    { workMap, askSet: waitingAskKeys(waitingAsks), missedSet },
    { hubs, filter, now },
  );

  const inRange = (at: number | undefined) => at !== undefined && at >= filter.from && at <= filter.to;
  const done = allRows.filter(row => isDoneInRange(row.ticket, filter.from, filter.to));
  const doing = allRows.filter(row => row.effectiveAt === 'doing');
  const waiting = allRows.filter(row => row.effectiveAt === 'waiting');
  const queued = allRows.filter(row => row.effectiveAt === 'queued');
  const otherClosed = allRows.filter(
    row => (row.effectiveAt === 'canceled' || row.effectiveAt === 'failed') && inRange(row.ticket.closed),
  );
  const stateAll = [...done, ...doing, ...waiting, ...queued];
  const buckets = timeBuckets(filter.range, now);
  const madeGroups = bucketItems(buckets, allRows, row => row.ticket.created);
  const doneGroups = bucketItems(buckets, done, row => row.ticket.closed);
  const { spanBuckets, medianTookMs, noStartCount } = buildSpanBuckets(done);
  const loading = hubsUnread(relevantHubs, reads.tickets, missedHubs);

  return {
    buckets,
    done,
    doing,
    waiting,
    queued,
    stateAll,
    listAll: sortRows([...stateAll, ...otherClosed]),
    madeGroups,
    doneGroups,
    madeTotal: madeGroups.reduce((sum, group) => sum + group.length, 0),
    spanBuckets,
    medianTookMs,
    noStartCount,
    projects: buildProjectRanks(relevantHubs, stateAll, missedSet, filter, hubs),
    mains: filter.scope === 'team' ? [] : buildMainRanks(stateAll),
    missedHubs,
    loading,
  };
}

export function filterTicketRows(summary: TicketsSummary, state: TicketStateFilter): TicketRow[] {
  if (state === 'doing') return sortRows(summary.doing);
  if (state === 'waiting') return sortRows(summary.waiting);
  if (state === 'queued') return sortRows(summary.queued);
  if (state === 'done') return sortRows(summary.done);
  return summary.listAll;
}
