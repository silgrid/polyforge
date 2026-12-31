import type {
  LinkLetter,
  LinkNode,
  LinksReply,
  LinkStart,
  TeamLetter,
  TeamReply,
  TeamStart,
  TicketWork,
} from '@polyforge/contract';
import type { DashboardFilter, DashboardRange, DrawerTicketEntry, HubTicketsSlice } from '../board.ts';
import { collectTicketEntries, isDoneInRange, matchesProject, projectKey, ticketMovedAt } from '../board.ts';
import { bucketItems, timeBuckets } from '../charts/buckets.ts';
import type { ChartSeries } from '../charts/buckets.ts';
import { round1 } from '../charts/scale.ts';
import { isPersonToSession, ownedIds } from '../graph/layout.ts';
import type { GraphData, GraphLayout, GraphLetter, GraphStart, LayoutEdge, LayoutNode } from '../graph/types.ts';

const me: LinkNode = { id: 'p:me', kind: 'person', name: '你' };

export function linkOwnSessions({ nodes, starts, letters }: LinksReply): LinksReply {
  const own = starts
    .filter(start => start.from.startsWith('s:'))
    .map(start => ({ ...start, from: me.id, to: start.from }));
  if (own.length === 0) return { nodes, starts, letters };
  return {
    nodes: [me, ...nodes.filter(node => node.id !== me.id)],
    starts: [...starts, ...own],
    letters,
  };
}

export function buildMineLinks(reply: LinksReply | undefined, project: string) {
  const rawStarts = reply?.starts ?? [];
  const rawLetters = reply?.letters ?? [];
  const starts = rawStarts.filter(item => matchesProject(item.project, project));
  const letters = rawLetters.filter(item => matchesProject(item.project, project));
  const unscopedStarts = project ? rawStarts.filter(item => !item.project).length : 0;
  return {
    data: linkOwnSessions({ nodes: reply?.nodes ?? [], starts, letters }),
    starts,
    letters,
    unscopedStarts,
  };
}

export function buildTeamLinks(
  reply: TeamReply | undefined,
  hub: string | undefined,
  project: string,
) {
  const peopleById = new Map<string, TeamReply['people'][number]>();
  const unrecorded = new Set<string>();
  const nodeMap = new Map<string, LinkNode>();
  let since: number | undefined;
  for (const node of reply?.nodes ?? []) nodeMap.set(node.id, node);
  for (const person of reply?.people ?? []) {
    peopleById.set(person.id, person);
    const id = `p:${person.id}`;
    if (!nodeMap.has(id)) nodeMap.set(id, { id, kind: 'person', name: person.name });
    if (person.since !== undefined) since = since === undefined ? person.since : Math.min(since, person.since);
    else unrecorded.add(id);
  }

  const rawStarts = reply?.starts ?? [];
  const starts = rawStarts.filter(item => {
    const key = item.project && hub ? projectKey(hub, item.project) : undefined;
    return matchesProject(key, project);
  });
  const letters = reply?.letters ?? [];
  const unscopedStarts = project
    ? rawStarts.filter(item => !item.project).reduce((sum, item) => sum + item.count, 0)
    : 0;

  const graphStarts: GraphStart[] = [];
  for (const row of starts) {
    const fullProject = row.project && hub ? projectKey(hub, row.project) : undefined;
    const personId = `p:${row.person}`;
    const base = { session: '', at: row.at, count: row.count, ...(fullProject && { project: fullProject }) };
    graphStarts.push({ from: row.from, to: row.to, ...base });
    if (row.from !== personId && nodeMap.has(personId)) {
      graphStarts.push({ from: personId, to: row.from, ...base });
    }
  }

  const graphLetters: GraphLetter[] = letters.map(row => ({
    from: nodeMap.has(row.a) ? row.a : `p:${row.a}`,
    to: nodeMap.has(row.b) ? row.b : `p:${row.b}`,
    at: row.at,
    session: '',
    count: row.count,
  }));

  return {
    data: { nodes: [...nodeMap.values()], starts: graphStarts, letters: graphLetters } satisfies GraphData,
    starts,
    letters,
    startCount: starts.reduce((sum, row) => sum + row.count, 0),
    letterCount: letters.reduce((sum, row) => sum + row.count, 0),
    since,
    unscopedStarts,
    peopleById,
    unrecorded,
  };
}

export function buildRoundStats(
  slices: readonly HubTicketsSlice[],
  workList: readonly TicketWork[],
  filter: DashboardFilter,
) {
  const entries = collectTicketEntries(slices, workList, filter.project);
  const doneInRange = entries.filter(entry => isDoneInRange(entry.ticket, filter.from, filter.to));
  const recorded = doneInRange.filter(entry => (entry.work?.rounds ?? 0) > 0);
  const hasOverFour = recorded.some(entry => (entry.work?.rounds ?? 0) > 4);
  const groups: DrawerTicketEntry[][] = [[], [], [], []];
  let totalRounds = 0;
  for (const entry of recorded) {
    const r = entry.work!.rounds;
    totalRounds += r;
    groups[Math.min(4, r) - 1]!.push(entry);
  }
  const buckets = groups.map((tickets, index) => {
    const num = index + 1;
    const suffix = num === 4 && hasOverFour ? '+' : '';
    return { label: `${num} 轮${suffix}`, title: `来回 ${num}${suffix} 轮的工单`, tickets };
  });

  const activeAndDone = entries.filter(
    entry => entry.ticket.at === 'doing' || entry.ticket.at === 'waiting' || doneInRange.includes(entry),
  );
  const topBack = activeAndDone
    .filter(entry => (entry.work?.rounds ?? 0) > 1)
    .sort((a, b) => {
      const diff = (b.work?.rounds ?? 0) - (a.work?.rounds ?? 0);
      if (diff !== 0) return diff;
      const timeB = b.ticket.closed ?? ticketMovedAt(b.ticket, b.work);
      const timeA = a.ticket.closed ?? ticketMovedAt(a.ticket, a.work);
      return timeB - timeA;
    })
    .slice(0, 5);

  return {
    buckets,
    recordedCount: recorded.length,
    unrecordedDone: doneInRange.length - recorded.length,
    average: recorded.length ? round1(totalRounds / recorded.length) : 0,
    topBack,
  };
}

export function buildTraffic(
  range: DashboardRange,
  now: number,
  teamMode: boolean,
  mine: { starts: readonly LinkStart[]; letters: readonly LinkLetter[] },
  team: { starts: readonly TeamStart[]; letters: readonly TeamLetter[]; since?: number },
) {
  const buckets = timeBuckets(range, now);
  if (!teamMode) {
    const startGroups = bucketItems(buckets, mine.starts, item => item.at);
    const letterGroups = bucketItems(buckets, mine.letters, item => item.at);
    const series: ChartSeries[] = [
      { name: '派活', color: 'c1', values: startGroups.map(group => group.length) },
      { name: '写信', color: 'c2', values: letterGroups.map(group => group.length) },
    ];
    return { buckets, series, hasData: mine.starts.length > 0 || mine.letters.length > 0, startGroups, letterGroups };
  }
  const startGroups = bucketItems(buckets, team.starts, item => item.at);
  const letterGroups = bucketItems(buckets, team.letters, item => item.at);
  const series: ChartSeries[] = [
    {
      name: '派活',
      color: 'c1',
      values: buckets.map((bucket, i) =>
        team.since === undefined || bucket.to <= team.since
          ? null
          : startGroups[i]!.reduce((sum, row) => sum + row.count, 0),
      ),
    },
    {
      name: '写信',
      color: 'c2',
      values: letterGroups.map(group => group.reduce((sum, row) => sum + row.count, 0)),
    },
  ];
  return { buckets, series, hasData: team.starts.length > 0 || team.letters.length > 0, startGroups: [], letterGroups: [] };
}

export function topPairs(layout: GraphLayout, nodeById: Map<string, LayoutNode>): LayoutEdge[] {
  return layout.edges
    .filter(edge => edge.kind === 'start' && nodeById.get(edge.to)?.kind === 'agent')
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
    .slice(0, 6);
}

export function edgeStarts(
  edge: LayoutEdge,
  allStarts: readonly LinkStart[],
  nodeById: ReadonlyMap<string, LayoutNode>,
): LinkStart[] {
  if (!isPersonToSession(edge, nodeById)) return edge.starts;
  const fromSessions = new Set(edge.starts.map(item => item.to));
  return allStarts.filter(item => fromSessions.has(item.from));
}

export function nodeConnections(layout: GraphLayout, node: LayoutNode) {
  const owned = ownedIds(layout, node.id);
  const startEdges = layout.edges
    .filter(edge => edge.kind === 'start' && (node.kind === 'agent' ? edge.to === node.id : edge.from === node.id))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const letterEdges = layout.edges
    .filter(edge => edge.kind === 'letter' && (owned.has(edge.from) || owned.has(edge.to)))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  return {
    startEdges,
    letterEdges,
    startCount: startEdges.reduce((sum, edge) => sum + edge.count, 0),
    liveCount: startEdges.reduce((sum, edge) => sum + edge.live, 0),
    letterCount: letterEdges.reduce((sum, edge) => sum + edge.count, 0),
  };
}
