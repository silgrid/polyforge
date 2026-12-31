import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject, projectKey } from '../board.ts';

export function Team({ filter, reads }: DashboardPageProps) {
  if (!filter.hub) {
    return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="团队">
      <header><h2>团队</h2></header>
      <div className="tile-body">
        <p className="blank">连上团队的 AIHub 才有这一页。</p>
      </div>
    </section>;
  }

  const people = reads.team.value?.people ?? [];
  const starts = reads.team.value?.starts.length ?? 0;
  const letters = reads.team.value?.letters.length ?? 0;
  const tickets = reads.tickets.flatMap(hub => (hub.value?.tickets ?? [])
    .filter(ticket => matchesProject(projectKey(hub.profile, ticket.project), filter.project)));

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="团队">
    <header><h2>团队</h2><small>{people.length} 人</small></header>
    <div className="tile-body">
      <p className="blank">成员 {people.length} 人 · 票 {tickets.length} 张 · 派活 {starts} 组 · 通信 {letters} 组</p>
    </div>
  </section>;
}
