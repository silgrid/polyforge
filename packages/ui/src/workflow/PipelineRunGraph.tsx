import type { PipelineProgressView, PipelineUnit, PipelineUnitState } from '@polyforge/contract';
import './pipeline-run-graph.css';

export type PipelineRunGraphProps = {
  pipeline: PipelineProgressView;
  stepLabel?: (id: string) => string;
};

type UnitBadgeKind = 'waiting' | 'running' | 'rework' | 'done' | 'reviewed' | 'merged' | 'failed';

const stateLabels: Record<PipelineUnitState, string> = {
  waiting: '等待中',
  running: '进行中',
  done: '已完成',
  rework: '退回修改',
  failed: '失败',
};

export function unitBadge(unit: PipelineUnit): { kind: UnitBadgeKind; text: string; extraNote?: string } {
  if (unit.state === 'done' && unit.note === '已合入') return { kind: 'merged', text: '已合入' };
  if (unit.state === 'done' && unit.note === '已审过') return { kind: 'reviewed', text: '已审过' };
  if (unit.state === 'failed' && unit.note === '没审过') return { kind: 'failed', text: '没审过' };
  return {
    kind: unit.state,
    text: stateLabels[unit.state],
    ...(unit.note ? { extraNote: unit.note } : {}),
  };
}

export function pipelineSummaryText(
  pipeline: PipelineProgressView,
  stepLabel: (id: string) => string = id => id,
): string {
  if (pipeline.status === 'missing') return `进度文件缺失（${pipeline.progress}）`;
  if (pipeline.status === 'invalid') return `进度文件读取失败（${pipeline.progress}）`;
  const units = pipeline.units ?? [];
  if (units.length === 0) return '暂无单元记录';
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const unit of units) {
    const badge = unitBadge(unit);
    if (badge.kind === 'merged') bump('已合入');
    else if (badge.kind === 'reviewed') bump('已审过');
    else if (badge.kind === 'failed') bump(badge.text);
    else if (badge.kind === 'rework') bump('退回修改');
    else if (badge.kind === 'waiting') bump('等待中');
    else if (badge.kind === 'running') bump(`${stepLabel(unit.step)}进行中`);
    else bump('已完成');
  }
  const parts = [...counts.entries()].map(([label, n]) => `${n} 个${label}`);
  return `${units.length} 个单元：${parts.join('、')}`;
}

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
