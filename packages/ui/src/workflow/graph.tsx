import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { LanePipeline, LaneStep, LaneTrialRow } from '@polyforge/contract';
import { budgetText } from '@polyforge/ui/kit/browser';
import {
  estimateTextWidth,
  layoutLaneDag,
  wrapIdentifier,
  type DagDirection,
  type DagNode,
  type DagPoint,
} from './dag-layout.ts';
import { runText } from './model.ts';
import './graph.css';

export type LaneGraphProps = {
  steps: LaneStep[];
  pipelines?: LanePipeline[];
  trial?: LaneTrialRow;
  backLabel?: string;
};

type Reached = { state: 'reached' | 'stopped' | 'unreached'; text: string };

function reached(step: LaneStep, trial: LaneTrialRow): Reached {
  if (trial.status === 'fail' && trial.at === step.id) return { state: 'stopped', text: '停在这里' };
  const times = trial.steps.filter(id => id === step.id).length;
  return times ? { state: 'reached', text: times > 1 ? `走了 ${times} 次` : '走到了' } : { state: 'unreached', text: '' };
}

function subtitleOf(step: LaneStep, pipeline?: LanePipeline, concurrent = false): string {
  if (pipeline) {
    if (concurrent) return '多个同时做';
    return step.metric === 'review' ? '来一个审一个' : '逐个处理';
  }
  const budget = budgetText(step.budget);
  return `${runText(step)}${budget ? ` · ${budget}` : ''}`;
}

function pathFromPoints(points: readonly DagPoint[]): string {
  if (points.length === 0) return '';
  if (points.length === 2) {
    return `M ${points[0]!.x} ${points[0]!.y} L ${points[1]!.x} ${points[1]!.y}`;
  }
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const curr = points[i]!;
    const next = points[i + 1]!;
    const mx = (curr.x + next.x) / 2;
    const my = (curr.y + next.y) / 2;
    d += ` Q ${curr.x} ${curr.y} ${mx} ${my}`;
  }
  const last = points[points.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
}

function orthoPath(points: readonly DagPoint[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
}

function useResponsiveDirection(ref: React.RefObject<HTMLDivElement | null>, threshold = 560): DagDirection {
  const [direction, setDirection] = useState<DagDirection>(() =>
    typeof window !== 'undefined' && window.innerWidth < threshold ? 'TB' : 'LR',
  );
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (width: number) => {
      if (width > 0) setDirection(width < threshold ? 'TB' : 'LR');
    };
    update(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) update(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, threshold]);
  return direction;
}

export function LaneGraph({ steps, pipelines, trial, backLabel = '返工' }: LaneGraphProps) {
  const arrow = useId();
  const backArrow = useId();
  const container = useRef<HTMLDivElement>(null);
  const direction = useResponsiveDirection(container, 560);

  const marks = useMemo(
    () => new Map(steps.map(step => [step.id, trial ? reached(step, trial) : undefined])),
    [steps, trial],
  );
  const titleLinesMap = useMemo(
    () => new Map(steps.map(step => [step.id, wrapIdentifier(step.id || '未命名', 22)])),
    [steps],
  );
  const maxTitleLines = useMemo(
    () => Math.max(1, ...[...titleLinesMap.values()].map(lines => lines.length)),
    [titleLinesMap],
  );
  const hasTrialLine = Boolean(trial && [...marks.values()].some(m => m?.text));
  const boxHeight = (hasTrialLine ? 66 : 52) + (maxTitleLines - 1) * 16;

  const layout = useMemo(() => layoutLaneDag({
    steps,
    pipelines,
    direction,
    nodeSize: (step, meta) => {
      const sub = subtitleOf(step, meta.pipeline, meta.concurrent);
      const markText = marks.get(step.id)?.text ?? '';
      const titleLines = titleLinesMap.get(step.id) ?? [step.id || '未命名'];
      const titleW = Math.max(...titleLines.map(line => estimateTextWidth(line, 13, true))) + 20;
      const width = Math.max(
        112,
        titleW,
        estimateTextWidth(sub, 10) + 18,
        markText ? estimateTextWidth(markText, 10) + 18 : 0,
      );
      return { width, height: boxHeight };
    },
  }), [steps, pipelines, direction, marks, titleLinesMap, boxHeight]);

  const backSummary = useMemo(
    () => layout.backs.map(trunk => `${trunk.froms.join('、')} → ${trunk.to}`).join('；'),
    [layout.backs],
  );

  const nodeSubtitle = (node: DagNode) => {
    const pipeline = node.pipelineIndex !== undefined ? pipelines?.[node.pipelineIndex] : undefined;
    return subtitleOf(node.step, pipeline, node.concurrent);
  };

  return <div ref={container} className="wf-graph-scroll">
    <svg
      role="img"
      aria-label={`主路径与${backLabel}`}
      data-direction={direction}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
    >
      <defs>
        <marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
          <path className="wf-graph-head" d="M0 0 L6 3 L0 6 Z" />
        </marker>
        <marker id={backArrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
          <path className="wf-graph-back-head" d="M0 0 L6 3 L0 6 Z" />
        </marker>
      </defs>

      {layout.groups.map(group => <g key={group.index} className="wf-graph-group">
        <rect className="wf-graph-group-box" x={group.x} y={group.y} width={group.width} height={group.height} rx="11" />
        <text className="wf-graph-group-title" x={group.labelPos.x} y={group.labelPos.y} textAnchor="middle" dominantBaseline="central">
          {group.label}
        </text>
      </g>)}

      {layout.edges.map((edge, idx) => <g key={`e-${idx}`}>
        <path
          className="wf-graph-edge"
          data-conditional={edge.conditional ? 'true' : undefined}
          markerEnd={`url(#${arrow})`}
          d={pathFromPoints(edge.points)}
        />
        {edge.label && <text
          className="wf-graph-label"
          x={edge.label.x}
          y={edge.label.y}
          textAnchor={edge.label.anchor}
          dominantBaseline="central"
        >{edge.label.text}</text>}
      </g>)}

      {layout.backs.map((trunk, idx) => <g key={`b-${idx}`} className="wf-graph-back-group">
        {trunk.spurs.map((spur, sIdx) => <path
          key={sIdx}
          className="wf-graph-back"
          strokeDasharray="5 3"
          d={orthoPath(spur.points)}
        />)}
        <path
          className="wf-graph-back"
          strokeDasharray="5 3"
          markerEnd={`url(#${backArrow})`}
          d={orthoPath(trunk.trunkPoints)}
        >
          <title>{trunk.label.text}</title>
        </path>
        <text
          className="wf-graph-label wf-graph-label-back"
          x={trunk.label.x}
          y={trunk.label.y}
          textAnchor={trunk.label.anchor}
          dominantBaseline="central"
        >{trunk.label.text}</text>
      </g>)}

      {layout.nodes.map(node => {
        const mark = marks.get(node.id);
        const sub = nodeSubtitle(node);
        const cx = node.x + node.width / 2;
        const titleLines = titleLinesMap.get(node.id) ?? [node.id || '未命名'];
        const lines = mark?.text ? [sub, mark.text] : [sub];
        const titleStartY = node.y + (lines.length === 2 ? 20 : 21);
        const subStartY = titleStartY + (titleLines.length - 1) * 16 + 17;
        return <g
          key={node.id}
          className="wf-graph-node"
          data-step={node.id}
          data-kind={node.step.run === 'session' ? 'session' : 'other'}
          data-conditional={node.conditional ? 'true' : undefined}
          data-concurrent={node.concurrent ? 'true' : undefined}
          data-trial={mark?.state}
        >
          {node.concurrent && <>
            <rect className="wf-graph-stack" x={node.x + 6} y={node.y + 6} width={node.width} height={node.height} rx="8" />
            <rect className="wf-graph-stack" x={node.x + 3} y={node.y + 3} width={node.width} height={node.height} rx="8" />
          </>}
          <rect className="wf-graph-box" x={node.x} y={node.y} width={node.width} height={node.height} rx="8" />
          {titleLines.map((line, idx) => <text
            key={`t-${idx}`}
            className="wf-graph-title"
            x={cx}
            y={titleStartY + idx * 16}
            textAnchor="middle"
            fontSize="13"
          >{line}</text>)}
          {lines.map((line, row) => <text
            key={`s-${row}`}
            className={row === 1 ? 'wf-graph-trial' : 'wf-graph-sub'}
            x={cx}
            y={subStartY + row * 14}
            textAnchor="middle"
            fontSize="10"
          >{line}</text>)}
        </g>;
      })}
    </svg>
    {backSummary && <small>{backLabel}（橙色虚线）：{backSummary}</small>}
  </div>;
}
