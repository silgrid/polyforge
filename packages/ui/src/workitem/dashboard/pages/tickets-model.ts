import type { DashTicket, TicketWork } from '@polyforge/contract';
import type {
  DashboardFilter,
  DashboardRange,
  DashboardReads,
  DashboardWaitingAsk,
  DrawerTicketEntry,
  HubOption,
  HubTicketsSlice,
} from '../board.ts';
import {
  isTicketIdle,
  matchesProject,
  parseProjectFilter,
  projectDisplay,
  projectKey,
} from '../board.ts';
import { bucketItems, timeBuckets, type TimeBucket } from '../charts/buckets.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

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
  done: '完成',
  doing: '在做',
  waiting: '等人',
  queued: '排队',
};

export function parseTicketFocus(value: string | undefined): TicketFocus | undefined {
  if (value === 'done' || value === 'doing' || value === 'waiting' || value === 'queued') return value;
  return undefined;
}

export type TicketRow = DrawerTicketEntry & {
  effectiveAt: DashTicket['at'];
  movedAt: number;
  idleDays: number;
  ownerName: string;
  placeName: string;
  agents: { name: string; live: boolean }[];
  stepText: string;
  stepTone?: 'wait' | 'idle';
  hasTrack: boolean;
  sessionLane: boolean;
};

export type HubProblem = {
  profile: string;
  name: string;
  kind: 'down' | 'old';
  refresh?: () => void;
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
  doneTotal: number;
  spanBuckets: { label: string; title: string; tickets: TicketRow[] }[];
  medianTookMs: number | null;
  projects: { key: string; name: string; count: number | null; done: number; open: number; tickets: TicketRow[] }[];
  mains: { session: string; title: string; owner: string; tickets: TicketRow[] }[];
  missedHubs: HubProblem[];
  teamProblem?: HubProblem;
  loading: boolean;
};

export function rangeWord(range: DashboardRange): string {
  if (range === 'today') return '今天';
  if (range === '30d') return '这 30 天';
  return '这 7 天';
}

export function everyWord(range: DashboardRange): string {
  return range === 'today' ? '每小时' : '每天';
}

function medianMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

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

function uniqueAgents(work: TicketWork | undefined): { name: string; live: boolean }[] {
  if (!work?.sessions.length) return [];
  const map = new Map<string, boolean>();
  for (const item of work.sessions) {
    map.set(item.name, Boolean(map.get(item.name) || item.live));
  }
  return [...map.entries()].map(([name, live]) => ({ name, live }));
}

function stepMeta(
  ticket: DashTicket,
  work: TicketWork | undefined,
  effectiveAt: DashTicket['at'],
  idleDays: number,
  ownerName: string,
  hasAsk: boolean,
  scope: DashboardFilter['scope'],
): { stepText: string; stepTone?: 'wait' | 'idle' } {
  if (effectiveAt === 'queued') return { stepText: '排队' };
  if (effectiveAt === 'done') return { stepText: '已完成' };
  if (effectiveAt === 'canceled') return { stepText: '已取消' };
  if (effectiveAt === 'failed') return { stepText: '失败' };
  if (effectiveAt === 'waiting') {
    const text = hasAsk || work?.wait || ticket.owner === 'me' || scope === 'mine'
      ? '等你回答'
      : ownerName !== '—' ? `等${ownerName}` : '等人';
    return { stepText: text, stepTone: 'wait' };
  }
  const active = work?.steps?.find(step => step.state === 'now' || step.state === 'wait' || step.state === 'failed');
  const base = ticket.lane === 'session' ? '在做' : (active?.name ?? ticket.step ?? '在做');
  if (idleDays > 0) return { stepText: `${base} · ${idleDays} 天没动`, stepTone: 'idle' };
  if (work && work.rounds > 1) return { stepText: `${base} · 第 ${work.rounds} 轮` };
  return { stepText: base };
}

function collectHubProblems(
  relevantHubs: readonly HubOption[],
  slices: readonly HubTicketsSlice[],
): HubProblem[] {
  const sliceByProfile = new Map(slices.map(slice => [slice.profile, slice]));
  const problems: HubProblem[] = [];
  for (const hub of relevantHubs) {
    const slice = sliceByProfile.get(hub.profile);
    const reason = slice?.value?.issue?.reason;
    if (reason === 'old' || hub.problem === '还没升级') {
      problems.push({ profile: hub.profile, name: hub.name, kind: 'old', refresh: slice?.refresh });
    } else if (slice?.error || reason || hub.problem) {
      problems.push({ profile: hub.profile, name: hub.name, kind: 'down', refresh: slice?.refresh });
    }
  }
  return problems;
}

function buildTicketRows(
  slices: readonly HubTicketsSlice[],
  workMap: ReadonlyMap<string, TicketWork>,
  askSet: ReadonlySet<string>,
  hubs: readonly HubOption[],
  filter: DashboardFilter,
  now: number,
  missedSet: ReadonlySet<string>,
): TicketRow[] {
  const rows: TicketRow[] = [];
  for (const slice of slices) {
    if (!slice.value || slice.value.issue || missedSet.has(slice.profile)) continue;
    for (const ticket of slice.value.tickets) {
      const key = projectKey(slice.profile, ticket.project);
      if (!matchesProject(key, filter.project)) continue;
      const work = workMap.get(`${slice.profile}/${ticket.id}`);
      const hasAsk = askSet.has(`${slice.profile}/${ticket.id}`) || askSet.has(`${slice.profile}/${ticket.slug}`);
      const effectiveAt = ticket.at === 'doing' && (hasAsk || Boolean(work?.wait)) ? 'waiting' : ticket.at;
      const movedAt = Math.max(ticket.moved, work?.moved ?? 0);
      const idleDays = isTicketIdle(movedAt, effectiveAt, now) ? Math.floor((now - movedAt) / DAY_MS) : 0;
      const ownerName = ticket.owner ? (slice.value.people[ticket.owner] ?? ticket.owner) : '—';
      const sessionLane = ticket.lane === 'session';
      const meta = stepMeta(ticket, work, effectiveAt, idleDays, ownerName, hasAsk, filter.scope);
      rows.push({
        hub: slice.profile,
        ticket,
        work,
        people: slice.value.people,
        effectiveAt,
        movedAt,
        idleDays,
        ownerName,
        placeName: projectDisplay(key, hubs),
        agents: uniqueAgents(work),
        stepText: meta.stepText,
        stepTone: meta.stepTone,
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
    filter.scope === 'mine' ? (reads.work.value?.work ?? []).map(item => [`${item.hub}/${item.wi}`, item]) : [],
  );
  const askSet = new Set(waitingAsks.map(ask => `${ask.profile}/${ask.wi}`));
  const allRows = buildTicketRows(reads.tickets, workMap, askSet, hubs, filter, now, missedSet);

  const inRange = (at: number | undefined) => at !== undefined && at >= filter.from && at <= filter.to;
  const done = allRows.filter(row => row.effectiveAt === 'done' && inRange(row.ticket.closed));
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
  const finished = done.filter(
    row => row.ticket.started !== undefined && row.ticket.closed !== undefined && row.ticket.closed >= row.ticket.started,
  );
  const spanBuckets = SPAN_DEFS.map(def => ({
    label: def.label,
    title: def.title,
    tickets: finished.filter(row => {
      const took = row.ticket.closed! - row.ticket.started!;
      return took >= def.min && took < def.max;
    }),
  }));
  const loading = reads.tickets.length > 0
    && reads.tickets.every(slice => slice.reading && slice.value === undefined && slice.error === undefined);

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
    doneTotal: doneGroups.reduce((sum, group) => sum + group.length, 0),
    spanBuckets,
    medianTookMs: medianMs(finished.map(row => row.ticket.closed! - row.ticket.started!)),
    projects: buildProjectRanks(relevantHubs, stateAll, missedSet, filter, hubs),
    mains: buildMainRanks(stateAll),
    missedHubs,
    teamProblem: filter.scope === 'team' ? missedHubs[0] : undefined,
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
