import type { CSSProperties } from 'react';
import type { DashboardPageProps, DrawerTicketEntry } from '../board.ts';
import { matchesProject, projectKey } from '../board.ts';

export function Overview({ filter, reads, waitingAsks, waitingSessions, onOpenDrawer }: DashboardPageProps) {
  const entries: DrawerTicketEntry[] = reads.tickets.flatMap(hub => (hub.value?.tickets ?? [])
    .filter(ticket => matchesProject(projectKey(hub.profile, ticket.project), filter.project))
    .map(ticket => ({
      hub: hub.profile,
      ticket,
      work: reads.work.value?.work.find(item => item.hub === hub.profile && item.wi === ticket.id),
      people: hub.value?.people,
    })));
  const active = entries.filter(entry => entry.ticket.at === 'doing' || entry.ticket.at === 'waiting');
  const done = entries.filter(entry => entry.ticket.at === 'done').length;
  const runs = (reads.runs.value?.runs ?? []).filter(run => matchesProject(run.project, filter.project)).length;
  const waiting = waitingAsks.length + waitingSessions.length;

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="总览">
    <header>
      <h2>总览</h2>
      <div className="tile-side">
        <button
          type="button"
          className="go"
          onClick={() => onOpenDrawer({ kind: 'list', title: '手上的票', tickets: active })}
        >手上的票 {active.length} 张</button>
      </div>
    </header>
    <div className="tile-body">
      <p className="blank">手上的票 {active.length} 张 · 完成 {done} 张 · 智能体跑了 {runs} 次 · 等你 {waiting} 件</p>
    </div>
  </section>;
}
