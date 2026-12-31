import { useState } from 'react';
import type { CSSProperties } from 'react';
import { AgentsPage, type AgentsView } from '../AgentsPage.tsx';
import type { DashboardPageProps } from '../board.ts';
import { parseProjectFilter } from '../board.ts';

export function Links({ filter, now, reads, onWrite, refreshToken }: DashboardPageProps) {
  const [agentsView, setAgentsView] = useState<AgentsView>({ all: false, grouping: 'machine', paging: { of: '', page: 0 } });
  const parsed = parseProjectFilter(filter.project);
  const projectName = parsed.kind === 'project' ? parsed.project : '';
  const teamMode = filter.scope === 'team';

  return <>
    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="协作">
      <header><h2>协作</h2></header>
      <div className="tile-body">
        <p className="blank">
          {teamMode
            ? `派活 ${reads.team.value?.starts.length ?? 0} 组 · 通信 ${reads.team.value?.letters.length ?? 0} 组`
            : `派活 ${reads.links.value?.starts.length ?? 0} 次 · 写信 ${reads.links.value?.letters.length ?? 0} 封`}
        </p>
      </div>
    </section>
    {teamMode && filter.hub && <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="队友公开的会话">
      <header><h2>队友公开的会话</h2></header>
      <div className="tile-body">
        <AgentsPage
          profile={filter.hub}
          project={projectName}
          now={now}
          token={refreshToken}
          view={agentsView}
          onView={setAgentsView}
          onWrite={onWrite}
        />
      </div>
    </section>}
  </>;
}
