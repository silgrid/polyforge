import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject } from '../board.ts';

export function Tasks({ filter, reads }: DashboardPageProps) {
  const runs = (reads.tasks.value?.runs ?? []).filter(run => matchesProject(run.project, filter.project));

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="任务">
    <header><h2>任务</h2><small>{runs.length} 次</small></header>
    <div className="tile-body">
      <p className="blank">{runs.length ? `这段时间有 ${runs.length} 次运行。` : '这段时间没有任务运行。'}</p>
    </div>
  </section>;
}
