import { useId } from 'react';
import { laneGraph } from './lane-graph.ts';
import type { RunView } from './butler-client.ts';

/**
 * A running work item's lane as a step graph: ×N on each step that ran, ● on the current one, the rewinds taken in red
 * with their count, the possible ones faint and dashed, a skipped step in a grey dashed box, and the landing lock's
 * uncounted re-entry under the line.
 */
export function RunDag({ run }: { run: RunView }) {
  const id = useId().replace(/:/g, '');
  const lock = run.lane.landing_lock;
  const graph = laneGraph(run.lane.steps, {
    runs: run.runs, currentStep: run.currentStep, skipped: run.skipped, rewinds: run.rewinds,
    ...(lock && run.lane.uncounted_rewinds ? { reentry: { enter: lock.enter, exit: lock.exit, count: run.counts.uncounted } } : {}),
  });
  const described = graph.nodes.map(node => `${node.id}${node.runs ? ` 运行 ${node.runs} 次` : ''}${node.state === 'current' ? ' 正在运行'
    : node.state === 'skipped' ? ' 已跳过' : ''}`).join('，');
  return <svg className="run-dag" role="img" aria-label={`车道步骤图：${described}`} viewBox={`0 0 ${graph.width} ${graph.height}`}
    width={graph.width} height={graph.height}>
    <defs>
      <marker id={`${id}-fw`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" className="run-dag-head" /></marker>
      <marker id={`${id}-rw`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" className="run-dag-head-taken" /></marker>
    </defs>
    {graph.forward.map(edge => <path key={`${edge.from}>${edge.to}`} d={edge.path} className="run-dag-forward"
      data-branch={edge.branch || undefined} markerEnd={`url(#${id}-fw)`} />)}
    {graph.rewinds.map(edge => <g key={`${edge.from}<${edge.to}`} className="run-dag-rewind" data-from={edge.from} data-to={edge.to}
      data-taken={edge.taken || undefined}>
      <path d={edge.path} markerEnd={edge.taken ? `url(#${id}-rw)` : undefined} />
      {edge.taken && <text x={edge.labelX} y={edge.labelY} textAnchor="middle">打回 {edge.count}</text>}
    </g>)}
    {graph.reentry && <g className="run-dag-reentry" data-taken={graph.reentry.count > 0 || undefined}>
      <path d={graph.reentry.path} markerEnd={`url(#${id}-fw)`} />
      <text x={graph.reentry.labelX} y={graph.reentry.labelY + 10} textAnchor="middle">
        基线移动 → 重回 {graph.reentry.to}（不计打回{graph.reentry.count ? `，已 ${graph.reentry.count} 次` : ''}）</text>
    </g>}
    {graph.nodes.map(node => <g key={node.id} className="run-dag-node" data-step={node.id} data-state={node.state} data-branch={node.branch || undefined}>
      <rect x={node.x} y={node.y} width={node.w} height={node.h} rx="7" />
      <text x={node.x + node.w / 2} y={node.y + (node.state === 'idle' ? node.h / 2 + 4 : node.h / 2 - 2)} textAnchor="middle">{node.id}</text>
      {node.state !== 'idle' && <text className="run-dag-mark" x={node.x + node.w / 2} y={node.y + node.h / 2 + 11} textAnchor="middle">
        {node.state === 'skipped' ? '已跳过' : `×${Math.max(node.runs, 1)}${node.state === 'current' ? ' ●' : ''}`}</text>}
    </g>)}
  </svg>;
}

/** 「打回 n/max · 基线移动 n/max · fixup n 次」: the counters the lane caps (fixup only when the lane has such a step). */
export function runCounts(run: RunView): string {
  const parts = [`打回 ${run.counts.rewinds}/${run.lane.max_rewinds}`];
  if (run.lane.uncounted_rewinds) parts.push(`基线移动重合 ${run.counts.uncounted}/${run.lane.uncounted_rewinds.max}`);
  if (run.lane.steps.some(step => step.fixup_only)) parts.push(`fixup ${run.counts.fixups} 次`);
  return parts.join(' · ');
}
