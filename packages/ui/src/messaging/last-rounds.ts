import type { AgentIndex, AgentRoundGroup } from '@polyforge/contract';

/**
 * An answer as the page shows it: an AIHub that did not answer this time stands with the rows and counts it last gave this
 * page. `wanted`: how many rows of a group were asked for; undefined keeps those shown, as a closed tab does, and 0, a
 * folded group, keeps that AIHub's own for when it opens again.
 */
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
