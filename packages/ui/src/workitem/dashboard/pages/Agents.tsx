import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject } from '../board.ts';

export function Agents({ filter, reads, agent, onClearAgent }: DashboardPageProps) {
  const list = agent ? (reads.agentRuns.value?.runs ?? []) : (reads.runs.value?.runs ?? []);
  const runs = agent ? list : list.filter(run => matchesProject(run.project, filter.project));

  return <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="智能体">
    <header>
      <h2>智能体</h2>
      {agent && <span className="picked">只看：{agent}<button type="button" aria-label="清除智能体筛选" onClick={onClearAgent}>×</button></span>}
      <small>{runs.length} 次</small>
    </header>
    <div className="tile-body">
      <p className="blank">{runs.length ? `共有 ${runs.length} 次会话记录。` : '这段时间没有智能体会话。'}</p>
    </div>
  </section>;
}
