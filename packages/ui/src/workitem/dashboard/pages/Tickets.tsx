import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject, projectKey } from '../board.ts';

export function Tickets({ filter, reads, onOpenDrawer }: DashboardPageProps) {
  const rows = reads.tickets.flatMap(hub => (hub.value?.tickets ?? [])
    .filter(ticket => matchesProject(projectKey(hub.profile, ticket.project), filter.project))
    .map(ticket => ({
      hub: hub.profile,
      ticket,
      work: reads.work.value?.work.find(item => item.hub === hub.profile && item.wi === ticket.id),
      people: hub.value?.people,
    })));

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="工单">
    <header><h2>工单</h2><small>{rows.length} 张</small></header>
    <div className="tile-body">
      {rows.length > 0
        ? <ul className="lines">
          {rows.slice(0, 10).map(entry => <li key={`${entry.hub}/${entry.ticket.id}`}>
            <button
              type="button"
              className="line"
              onClick={() => onOpenDrawer({ kind: 'ticket', hub: entry.hub, id: entry.ticket.id, fallback: entry })}
            >
              <span><strong>{entry.ticket.title}</strong><small>{entry.ticket.slug}</small></span>
            </button>
          </li>)}
        </ul>
        : <p className="blank">没有符合条件的工单。</p>}
    </div>
  </section>;
}
