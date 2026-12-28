import type { AgentIndex, AgentRoundGroup } from '@polyforge/contract';

export function withLastRounds(next: AgentIndex, before: AgentIndex | undefined, wanted: (group: AgentRoundGroup) => number | undefined): AgentIndex {
  const silent = before?.hubs.filter(({ profile }) => next.missing.some(row => row.profile === profile)) ?? [];
  const groups = Object.fromEntries(Object.entries(next.groups).map(([name, { total, rows }]) => {
    const group = name as AgentRoundGroup, count = wanted(group), last = before?.groups[group]?.rows ?? [];
    const kept = last.filter(row => silent.some(({ profile }) => profile === row.profile));
    return [group, { total: silent.reduce((sum, hub) => sum + (hub.total[group] ?? 0), total),
      rows: count === undefined ? last : [...rows, ...kept].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)).slice(0, count || undefined) }];
  }));
  return { ...next, hubs: [...next.hubs, ...silent], groups };
}

export function roundsAt({ groups, missing, hubs }: AgentIndex, profile: string): AgentIndex {
  const own = <T extends { profile?: string }>(rows: T[] = []) => rows.filter(row => row.profile === profile);
  const at = own(hubs);
  return { missing: own(missing), hubs: at, notices: [], groups: Object.fromEntries((['pending', 'away', 'done'] as const)
    .map(group => [group, { total: at[0]?.total[group] ?? 0, rows: own(groups[group]?.rows) }])) };
}
