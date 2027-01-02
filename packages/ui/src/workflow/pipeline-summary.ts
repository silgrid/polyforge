import type { PipelineProgressView, PipelineUnit, PipelineUnitState } from '@polyforge/contract';

export type UnitBadgeKind = 'waiting' | 'running' | 'rework' | 'done' | 'reviewed' | 'merged' | 'failed';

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

export function unitDependencyText(
  unit: PipelineUnit,
  labelOf: ReadonlyMap<string, string>,
): string | undefined {
  if (!unit.waiting_for?.length) return undefined;
  const names = unit.waiting_for.map(id => labelOf.get(id) ?? id).join('、');
  return unit.state === 'waiting' ? `等待 ${names}` : `前置 ${names}`;
}
