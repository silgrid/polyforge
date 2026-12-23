import { useId } from 'react';
import type { KeyboardEvent } from 'react';
import type { LaneStep } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';
import { harnessModelText } from '../kit/model-label.ts';
import { runText, stepModel, stepUsesSession } from './model.ts';
import type { WorkflowModels } from './types.ts';
import './graph.css';
export type LaneStepState = 'pending' | 'running' | 'done' | 'skipped' | 'stopped';
export type LaneStepStatus = { state: LaneStepState; reworks?: number; durationMs?: number; model?: string };
export type LaneGraphProps = {
  steps: LaneStep[]; selected?: number; onSelect?: (index: number) => void; models?: WorkflowModels;
  /** One entry per step, aligned by index; steps without an entry have no status lines. */
  status?: readonly (LaneStepStatus | undefined)[];
};
type CaptionLine = { text: string; title?: string };
const stateText: Record<LaneStepState, string> = { pending: '未开始', running: '运行中', done: '完成', skipped: '跳过', stopped: '已中断' };
/** A session step's models one per line, first choice on top: the harness and the model's name, the full candidate in the title. */
function captionLines(step: LaneStep, models: WorkflowModels | undefined, showModels: boolean): CaptionLine[] {
  if (!stepUsesSession(step) || !models || !showModels) return [{ text: `${runText[step.run]}${step.budget ? ` · ${step.budget}` : ''}` }];
  const found = stepModel(step, models);
  if (found.kind === 'unknown') return [{ text: '模型未知', title: found.text }];
  if (found.kind !== 'models') return [{ text: '未配置模型' }];
  return found.models.map(candidate => ({ text: harnessModelText(candidate), title: candidate }));
}
function statusLines(status: LaneStepStatus | undefined): CaptionLine[] {
  if (!status) return [];
  const reworks = status.reworks && status.reworks > 0 ? ` · 退回 ${status.reworks} 次` : '';
  const lines: CaptionLine[] = [{ text: `${stateText[status.state]}${reworks}` }];
  if (status.durationMs !== undefined && Number.isFinite(status.durationMs)) lines.push({ text: `用时 ${formatDuration(status.durationMs)}` });
  const model = status.model?.trim();
  if (model && status.state !== 'pending') lines.push({ text: model });
  return lines;
}
export function LaneGraph({ steps, selected, onSelect, models, status }: LaneGraphProps) {
  const arrow = useId();
  const captions = steps.map(step => captionLines(step, models, !status));
  const statuses = steps.map((_, index) => statusLines(status?.[index]));
  const widths = steps.map((step, index) => Math.max(112, 30 + Math.max(
    step.id.length * 9,
    ...captions[index].map(line => line.text.length * 6),
    ...statuses[index].map(line => line.text.length * 6),
  )));
  const rows = Math.max(1, ...steps.map((_, index) => captions[index].length + statuses[index].length));
  const height = 32 + rows * 14, foot = 18 + height;
  const gap = 34, offset = (index: number) => 8 + widths.slice(0, index).reduce((sum, width) => sum + width + gap, 0);
  const center = (index: number) => offset(index) + widths[index] / 2;
  const back = steps.flatMap((step, index) => (step.back ?? []).map(target => ({
    from: index, to: steps.findIndex(item => item.id === target), label: `${step.id || '未命名'} → ${target}`,
  }))).filter(link => link.to >= 0);
  const total = Math.max(140, offset(steps.length - 1) + (widths.at(-1) ?? 0) + 8);
  function key(event: KeyboardEvent<SVGGElement>, index: number) {
    if (!onSelect) return;
    const next = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? index - 1
      : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1 : undefined;
    if (next !== undefined) {
      event.preventDefault(); event.stopPropagation();
      if (next >= 0 && next < steps.length) {
        onSelect(next);
        const nodes = event.currentTarget.parentElement?.querySelectorAll<SVGElement>('.wf-graph-node');
        (nodes?.[next] as SVGElement & { focus?: () => void } | undefined)?.focus?.();
      }
    } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(index); }
  }
  return <div className="wf-graph-scroll">
    <svg role="img" aria-label="主路径与返工" width={total} height={foot + 4 + back.length * 17}>
      <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path fill="currentColor" d="M0 0 L6 3 L0 6 Z"/></marker></defs>
      {steps.map((step, index) => {
        const width = widths[index], picked = selected === index, lines = captions[index], extra = statuses[index];
        const top = (rows - lines.length - extra.length) * 7, state = status?.[index]?.state;
        return <g key={`${index}-${step.id}`} className={onSelect ? 'wf-graph-node selectable' : 'wf-graph-node'}
          role={onSelect ? 'button' : undefined} tabIndex={onSelect ? 0 : undefined}
          aria-label={onSelect ? `步骤 ${step.id || '未命名'}` : undefined} aria-pressed={onSelect ? picked : undefined}
          data-state={state} transform={`translate(${offset(index)} 18)`} onClick={onSelect ? () => onSelect(index) : undefined}
          onKeyDown={onSelect ? event => key(event, index) : undefined}>
          <rect className="wf-graph-box" width={width} height={height} rx="7"/>
          {step.run === 'session' && <rect width="3" height={height} rx="1.5" className="wf-graph-mark"/>}
          <text x={width / 2} y={top + 20} textAnchor="middle" fontSize="13">{step.id || '未命名'}</text>
          {lines.map((line, row) => <text key={row} x={width / 2} y={top + 36 + row * 14} textAnchor="middle" fontSize="10">
            {line.title && <title>{line.title}</title>}{line.text}</text>)}
          {extra.map((line, row) => <text key={`status-${row}`} className="wf-graph-status" x={width / 2}
            y={top + 36 + (lines.length + row) * 14} textAnchor="middle" fontSize="10">{line.text}</text>)}
          {index > 0 && <path className="wf-graph-edge" markerEnd={`url(#${arrow})`} d={`M ${-gap + 2} ${height / 2} h ${gap - 8}`}/>}
        </g>;
      })}
      {back.map((link, index) => <path key={index} className="wf-graph-back" strokeDasharray="4 2"
        markerEnd={`url(#${arrow})`} d={`M ${center(link.from) + 10} ${foot} V ${foot + 12 + 17 * index} H ${center(link.to) - 10} V ${foot + 1}`}><title>{link.label}</title></path>)}
    </svg>
    {!!back.length && <small>返工（虚线）：{back.map(link => link.label).join('；')}</small>}
  </div>;
}
