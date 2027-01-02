import type { PipelineProgressView } from '@polyforge/contract';
import { pipelineSummaryText, unitBadge } from './pipeline-summary.ts';
import './pipeline-run-graph.css';

export { pipelineSummaryText, unitBadge };

export type PipelineRunGraphProps = {
  pipeline: PipelineProgressView;
  stepLabel?: (id: string) => string;
};

export function PipelineRunGraph({ pipeline, stepLabel = id => id }: PipelineRunGraphProps) {
  if (pipeline.status === 'missing') {
    return <p className="wf-pipe-note" role="status">
      进度文件缺失（<code>{pipeline.progress}</code>），暂无法显示各单元进度
    </p>;
  }
  if (pipeline.status === 'invalid') {
    return <p className="wf-pipe-note" data-tone="error" role="status">
      进度文件读取失败（<code>{pipeline.progress}</code>）：{pipeline.error}
    </p>;
  }
  const units = pipeline.units ?? [];
  if (units.length === 0) {
    return <p className="wf-pipe-note" role="status">暂无单元记录</p>;
  }
  const labelOf = new Map(units.map(unit => [unit.id, unit.label]));
  return <div className="wf-pipe-grid" role="list" aria-label={pipeline.label ?? '流水线单元进度'}>
    {units.map(unit => {
      const badge = unitBadge(unit);
      const deps = unit.waiting_for?.length
        ? `等待 ${unit.waiting_for.map(id => labelOf.get(id) ?? id).join('、')}`
        : undefined;
      return <div
        key={unit.id}
        className="wf-pipe-row"
        role="listitem"
        data-unit={unit.id}
        data-step={unit.step}
        data-state={unit.state}
        data-badge={badge.kind}
      >
        <span className="wf-pipe-unit" title={unit.id}>{unit.label}</span>
        <span className="wf-pipe-steps">
          {pipeline.steps.map(stepId => {
            const active = stepId === unit.step;
            return <span
              key={stepId}
              className="wf-pipe-stage"
              data-active={active ? 'true' : undefined}
              data-badge={active ? badge.kind : undefined}
            >
              {stepLabel(stepId)}
            </span>;
          })}
        </span>
        <span className="wf-pipe-badge" data-badge={badge.kind}>{badge.text}</span>
        {badge.extraNote && <span className="wf-pipe-extra">{badge.extraNote}</span>}
        {deps && <span className="wf-pipe-wait">{deps}</span>}
      </div>;
    })}
  </div>;
}
