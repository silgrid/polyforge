import type { DashTicket, TeamLetter, TeamReply, TeamStart } from '@polyforge/contract';
import type {
  DashboardFilter,
  DashboardReads,
  DrawerTicketEntry,
  HubOption,
  HubProblem,
  HubTicketsSlice,
} from '../board.ts';
import { isDoneInRange, matchesProject, projectKey } from '../board.ts';
import { bucketItems, timeBuckets, type TableData, type TimeBucket } from '../charts/buckets.ts';
import { idleText } from '../words.ts';

export type TeamTicketRow = DrawerTicketEntry & {
  stepText: string;
  stepTone?: 'wait' | 'idle';
};

export type TeamStartBucket = {
  at: number;
  project?: string;
  count: number;
};

export type TeamPersonSummary = {
  id: string;
  name: string;
  since?: number;
  busy?: number;
  doing: TeamTicketRow[];
  done: DrawerTicketEntry[];
  starts: TeamStartBucket[];
  dispatchCount: number | null;
  heat: (number | null)[];
  heatStarts: TeamStartBucket[][];
};

export type TeamPairSummary = {
  key: string;
  label: string;
  count: number;
  rows: { at: number; count: number }[];
};

export type TeamSummary = {
  buckets: TimeBucket[];
  people: TeamPersonSummary[];
  mostDispatches: number;
  earliestSince?: number;
  unscopedStarts: number;
  heatTable: TableData;
  pairs: TeamPairSummary[];
  letterTotal: number;
  ticketProblem?: HubProblem;
  pageProblem?: HubProblem;
  loading: boolean;
};

function ticketStep(ticket: DashTicket, now: number): { stepText: string; stepTone?: 'wait' | 'idle' } {
  if (ticket.at === 'waiting') {
    return { stepText: ticket.step ? `${ticket.step} · 等人` : '等人', stepTone: 'wait' };
  }
  const base = ticket.lane === 'session' ? '在做' : (ticket.step ?? '在做');
  const idle = idleText(ticket.moved, ticket.at, now);
  if (idle) return { stepText: `${base} · ${idle}`, stepTone: 'idle' };
  return { stepText: base };
}

function groupStarts(starts: readonly TeamStart[]): TeamStartBucket[] {
  const byKey = new Map<string, TeamStartBucket>();
  for (const row of starts) {
    const key = `${row.at}\0${row.project ?? ''}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += row.count;
    } else {
      byKey.set(key, { at: row.at, ...(row.project ? { project: row.project } : {}), count: row.count });
    }
  }
  return [...byKey.values()].sort((a, b) => b.at - a.at);
}

function buildPairs(
  letters: readonly TeamLetter[],
  people: readonly TeamReply['people'][number][],
): { pairs: TeamPairSummary[]; letterTotal: number } {
  const order = new Map<string, number>();
  const names = new Map<string, string>();
  people.forEach((person, index) => {
    order.set(person.id, index);
    names.set(person.id, person.name);
  });

  const grouped = new Map<string, { label: string; count: number; byAt: Map<number, number> }>();
  let letterTotal = 0;

  for (const row of letters) {
    letterTotal += row.count;
    const rankA = order.get(row.a) ?? Number.MAX_SAFE_INTEGER;
    const rankB = order.get(row.b) ?? Number.MAX_SAFE_INTEGER;
    const ordered = rankA !== rankB
      ? (rankA < rankB ? [row.a, row.b] : [row.b, row.a])
      : [row.a, row.b].sort();
    const key = `${ordered[0]}\0${ordered[1]}`;
    const label = `${names.get(ordered[0]!) ?? ordered[0]!} ↔ ${names.get(ordered[1]!) ?? ordered[1]!}`;
    const entry = grouped.get(key) ?? { label, count: 0, byAt: new Map<number, number>() };
    entry.count += row.count;
    entry.byAt.set(row.at, (entry.byAt.get(row.at) ?? 0) + row.count);
    grouped.set(key, entry);
  }

  const pairs = [...grouped.entries()]
    .map(([key, entry]) => ({
      key,
      label: entry.label,
      count: entry.count,
      rows: [...entry.byAt.entries()]
        .map(([at, count]) => ({ at, count }))
        .sort((a, b) => b.at - a.at),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 6);

  return { pairs, letterTotal };
}

function buildHeatTable(
  buckets: readonly TimeBucket[],
  people: readonly TeamPersonSummary[],
): TableData {
  return {
    headers: ['时间', ...people.map(person => person.name)],
    rows: buckets.map((bucket, index) => [
      bucket.title,
      ...people.map(person => (person.heat[index] === null ? '没记' : String(person.heat[index]))),
    ]),
  };
}

function resolveProblems(
  hub: HubOption | undefined,
  hubProfile: string,
  teamSlice: DashboardReads['team'],
  ticketSlice: HubTicketsSlice | undefined,
): { pageProblem?: HubProblem; ticketProblem?: HubProblem } {
  const hubName = hub?.name ?? hubProfile;
  const teamIssue = teamSlice.value?.issue;
  const ticketIssue = ticketSlice?.value?.issue;
  const refreshAll = () => {
    teamSlice.refresh();
    ticketSlice?.refresh();
  };

  if (teamIssue?.reason === 'old' || ticketIssue?.reason === 'old' || hub?.problem === '还没升级') {
    return { pageProblem: { profile: hubProfile, name: hubName, kind: 'old', reason: '还没升级' } };
  }
  if ((teamSlice.error && !teamSlice.value) || teamIssue) {
    return { pageProblem: { profile: hubProfile, name: hubName, kind: 'down', reason: '没读到', refresh: refreshAll } };
  }
  if (hub?.problem && !teamSlice.value) {
    return { pageProblem: { profile: hubProfile, name: hubName, kind: 'down', reason: hub.problem, refresh: refreshAll } };
  }
  if (ticketSlice && ((ticketSlice.error && !ticketSlice.value) || ticketIssue)) {
    return { ticketProblem: { profile: hubProfile, name: hubName, kind: 'down', reason: '没读到', refresh: ticketSlice.refresh } };
  }
  return {};
}

function buildPerson(
  person: TeamReply['people'][number],
  buckets: readonly TimeBucket[],
  doing: TeamTicketRow[],
  done: DrawerTicketEntry[],
  starts: readonly TeamStart[],
): TeamPersonSummary {
  const groups = bucketItems(buckets, starts, item => item.at);
  const heat: (number | null)[] = [];
  const heatStarts: TeamStartBucket[][] = [];
  const keptRaw: TeamStart[] = [];
  let hasKept = false;
  let total = 0;

  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i]!;
    if (person.since === undefined || bucket.to <= person.since) {
      heat.push(null);
      heatStarts.push([]);
      continue;
    }
    hasKept = true;
    const cellStarts = groups[i]!;
    keptRaw.push(...cellStarts);
    const count = cellStarts.reduce((sum, item) => sum + item.count, 0);
    total += count;
    heat.push(count);
    heatStarts.push(groupStarts(cellStarts));
  }

  doing.sort((a, b) => {
    const rank = (row: TeamTicketRow) => (row.stepTone === 'wait' ? 0 : row.stepTone === 'idle' ? 1 : 2);
    return rank(a) - rank(b) || b.ticket.moved - a.ticket.moved;
  });
  done.sort((a, b) => (b.ticket.closed ?? b.ticket.moved) - (a.ticket.closed ?? a.ticket.moved));

  return {
    id: person.id,
    name: person.name,
    since: person.since,
    busy: person.busy,
    doing,
    done,
    starts: hasKept ? groupStarts(keptRaw) : [],
    dispatchCount: hasKept ? total : null,
    heat,
    heatStarts,
  };
}

function collectPersonWork(
  hubProfile: string,
  filter: DashboardFilter,
  now: number,
  ticketSlice: HubTicketsSlice | undefined,
  rawStarts: readonly TeamStart[],
) {
  const doingByPerson = new Map<string, TeamTicketRow[]>();
  const doneByPerson = new Map<string, DrawerTicketEntry[]>();
  const startsByPerson = new Map<string, TeamStart[]>();

  if (ticketSlice?.value && !ticketSlice.value.issue) {
    for (const ticket of ticketSlice.value.tickets) {
      if (!matchesProject(projectKey(hubProfile, ticket.project), filter.project)) continue;
      const personId = ticket.owner || ticket.reporter;
      if (!personId) continue;
      const entry: DrawerTicketEntry = { hub: hubProfile, ticket, people: ticketSlice.value.people };
      if (ticket.at === 'doing' || ticket.at === 'waiting') {
        const list = doingByPerson.get(personId) ?? [];
        list.push({ ...entry, ...ticketStep(ticket, now) });
        doingByPerson.set(personId, list);
      } else if (isDoneInRange(ticket, filter.from, filter.to)) {
        const list = doneByPerson.get(personId) ?? [];
        list.push(entry);
        doneByPerson.set(personId, list);
      }
    }
  }

  for (const item of rawStarts) {
    const key = item.project && hubProfile ? projectKey(hubProfile, item.project) : undefined;
    if (!matchesProject(key, filter.project)) continue;
    const list = startsByPerson.get(item.person) ?? [];
    list.push(item);
    startsByPerson.set(item.person, list);
  }

  return { doingByPerson, doneByPerson, startsByPerson };
}

export function buildTeamSummary(input: {
  filter: DashboardFilter;
  now: number;
  hubs: readonly HubOption[];
  reads: Pick<DashboardReads, 'team' | 'tickets'>;
}): TeamSummary {
  const { filter, now, hubs, reads } = input;
  const hubProfile = filter.hub ?? '';
  const hub = hubs.find(item => item.profile === hubProfile);
  const ticketSlice = reads.tickets.find(slice => slice.profile === hubProfile);
  const { pageProblem, ticketProblem } = resolveProblems(hub, hubProfile, reads.team, ticketSlice);
  const loading = !pageProblem && reads.team.reading && !reads.team.value;
  const buckets = timeBuckets(filter.range, now);

  const rawPeople = reads.team.value?.people ?? [];
  const rawStarts = reads.team.value?.starts ?? [];
  const rawLetters = reads.team.value?.letters ?? [];
  const unscopedStarts = filter.project
    ? rawStarts.filter(item => !item.project).reduce((sum, item) => sum + item.count, 0)
    : 0;
  const { doingByPerson, doneByPerson, startsByPerson } = collectPersonWork(
    hubProfile, filter, now, ticketSlice, rawStarts,
  );

  let earliestSince: number | undefined;
  const people = rawPeople.map(person => {
    if (person.since !== undefined) {
      earliestSince = earliestSince === undefined ? person.since : Math.min(earliestSince, person.since);
    }
    return buildPerson(
      person,
      buckets,
      doingByPerson.get(person.id) ?? [],
      doneByPerson.get(person.id) ?? [],
      startsByPerson.get(person.id) ?? [],
    );
  });

  const mostDispatches = Math.max(1, ...people.map(person => person.dispatchCount ?? 0));
  const { pairs, letterTotal } = buildPairs(rawLetters, rawPeople);

  return {
    buckets,
    people,
    mostDispatches,
    earliestSince,
    unscopedStarts,
    heatTable: buildHeatTable(buckets, people),
    pairs,
    letterTotal,
    ticketProblem,
    pageProblem,
    loading,
  };
}
