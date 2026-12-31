import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject, projectKey } from '../board.ts';

export function Overview({ filter, reads, waitingAsks, waitingSessions }: DashboardPageProps) {
  const tickets = reads.tickets.flatMap(hub => (hub.value?.tickets ?? [])
    .filter(ticket => matchesProject(projectKey(hub.profile, ticket.project), filter.project)));
  const active = tickets.filter(ticket => ticket.at === 'doing' || ticket.at === 'waiting').length;
  const done = tickets.filter(ticket => ticket.at === 'done').length;
  const runs = (reads.runs.value?.runs ?? []).filter(run => matchesProject(run.project, filter.project)).length;
  const waiting = waitingAsks.length + waitingSessions.length;

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="总览">
    <header><h2>总览</h2></header>
    <div className="tile-body">
      <p className="blank">手上的票 {active} 张 · 完成 {done} 张 · 智能体跑了 {runs} 次 · 等你 {waiting} 件</p>
    </div>
  </section>;
}
