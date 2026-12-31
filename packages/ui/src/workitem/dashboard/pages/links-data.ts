import type {
  AgentRun,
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
import { matchesProject, projectKey } from '../board.ts';
import { bucketItems, timeBuckets } from '../charts/buckets.ts';
import type { ChartSeries } from '../charts/buckets.ts';
import { round1 } from '../charts/scale.ts';
import type { GraphLayout, LayoutEdge, LayoutNode } from '../graph/types.ts';

export function buildMineLinks(reply: LinksReply | undefined, project: string) {
  const rawStarts = reply?.starts ?? [];
  const rawLetters = reply?.letters ?? [];
  const starts = rawStarts.filter(item => matchesProject(item.project, project));
  const letters = rawLetters.filter(item => matchesProject(item.project, project));
  const unscopedStarts = project ? rawStarts.filter(item => !item.project).length : 0;
  return {
    data: { nodes: reply?.nodes ?? [], starts, letters } satisfies LinksReply,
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
  const nodeMap = new Map<string, LinkNode>();
  let since: number | undefined;
  for (const node of reply?.nodes ?? []) nodeMap.set(node.id, node);
  for (const person of reply?.people ?? []) {
    peopleById.set(person.id, person);
    const id = `p:${person.id}`;
    if (!nodeMap.has(id)) nodeMap.set(id, { id, kind: 'person', name: person.name });
    if (person.since !== undefined) since = since === undefined ? person.since : Math.min(since, person.since);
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

  const graphStarts: LinkStart[] = [];
  for (const row of starts) {
    const fullProject = row.project && hub ? projectKey(hub, row.project) : undefined;
    const personId = `p:${row.person}`;
    for (let i = 0; i < row.count; i++) {
      graphStarts.push({ from: row.from, to: row.to, session: '', at: row.at, ...(fullProject && { project: fullProject }) });
      if (row.from !== personId && nodeMap.has(personId)) {
        graphStarts.push({ from: personId, to: row.from, session: '', at: row.at, ...(fullProject && { project: fullProject }) });
      }
    }
  }

  const graphLetters: LinkLetter[] = [];
  for (const row of letters) {
    const from = nodeMap.has(row.a) ? row.a : `p:${row.a}`;
    const to = nodeMap.has(row.b) ? row.b : `p:${row.b}`;
    for (let i = 0; i < row.count; i++) {
      graphLetters.push({ from, to, at: row.at, session: '' });
    }
  }

  return {
    data: { nodes: [...nodeMap.values()], starts: graphStarts, letters: graphLetters } satisfies LinksReply,
    starts,
    letters,
    startCount: starts.reduce((sum, row) => sum + row.count, 0),
    letterCount: letters.reduce((sum, row) => sum + row.count, 0),
    since,
    unscopedStarts,
    peopleById,
  };
}

export function buildRoundStats(
  slices: readonly HubTicketsSlice[],
  workList: readonly TicketWork[],
  filter: DashboardFilter,
) {
  const workByKey = new Map(workList.map(item => [`${item.hub}/${item.wi}`, item]));
  const entries: DrawerTicketEntry[] = [];
  for (const slice of slices) {
    for (const ticket of slice.value?.tickets ?? []) {
      if (!matchesProject(projectKey(slice.profile, ticket.project), filter.project)) continue;
      entries.push({
        hub: slice.profile,
        ticket,
        work: workByKey.get(`${slice.profile}/${ticket.id}`),
        people: slice.value?.people,
      });
    }
  }

  const doneInRange = entries.filter(
    entry => entry.ticket.at === 'done'
      && entry.ticket.closed !== undefined
      && entry.ticket.closed >= filter.from
      && entry.ticket.closed <= filter.to,
  );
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
    return { label: `${num} 轮${suffix}`, title: `来回 ${num}${suffix} 轮的票`, tickets };
  });

  const activeAndDone = entries.filter(
    entry => entry.ticket.at === 'doing' || entry.ticket.at === 'waiting' || doneInRange.includes(entry),
  );
  const topBack = activeAndDone
    .filter(entry => (entry.work?.rounds ?? 0) > 1)
    .sort((a, b) => {
      const diff = (b.work?.rounds ?? 0) - (a.work?.rounds ?? 0);
      if (diff !== 0) return diff;
      const timeB = b.ticket.closed ?? Math.max(b.ticket.moved, b.work?.moved ?? 0);
      const timeA = a.ticket.closed ?? Math.max(a.ticket.moved, a.work?.moved ?? 0);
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

export function nodeConnections(layout: GraphLayout, node: LayoutNode) {
  const owned = new Set<string>([node.id]);
  if (node.kind === 'person') {
    for (const edge of layout.edges) {
      if (edge.kind === 'start' && edge.from === node.id) owned.add(edge.to);
    }
  }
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

export function groupTeamEdgeBuckets(edge: LayoutEdge): { at: number; project?: string; count: number }[] {
  const items = edge.kind === 'letter' ? edge.letters : edge.starts;
  const map = new Map<string, { at: number; project?: string; count: number }>();
  for (const item of items) {
    const project = edge.kind === 'start' ? item.project : undefined;
    const key = `${item.at}\0${project ?? ''}`;
    const entry = map.get(key);
    if (entry) entry.count += 1;
    else map.set(key, { at: item.at, ...(project && { project }), count: 1 });
  }
  return [...map.values()].sort((a, b) => b.at - a.at);
}

export function resolveFocusEffect(
  focus: string | undefined,
  lastFocus: string | undefined,
  filterKey: string,
  lastFilter: string,
): 'apply' | 'clear' | 'none' {
  if (focus && focus !== lastFocus) return 'apply';
  if (focus && filterKey !== lastFilter) return 'clear';
  return 'none';
}

export function toDrawerRun(start: LinkStart, nodeById: Map<string, LinkNode>): AgentRun {
  const from = nodeById.get(start.from);
  const to = nodeById.get(start.to);
  return {
    session: start.session,
    title: `${from?.name ?? start.from} → ${to?.name ?? start.to}`,
    ...(to?.kind === 'agent' && { agent: { id: to.id, name: to.name } }),
    harness: to?.harness ?? from?.harness ?? 'claude',
    ...(start.project && { project: start.project }),
    by: { kind: 'user' },
    at: start.at,
    last: start.at,
    ...(start.live && { state: 'running' as const }),
  };
}
