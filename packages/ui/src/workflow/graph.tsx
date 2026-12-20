import { useId } from 'react';
import type { KeyboardEvent } from 'react';
import type { LaneStep } from '@polyforge/contract';
import { modelLine, runText, stepUsesSession } from './model.ts';
import type { WorkflowModels } from './types.ts';
import './graph.css';
export type LaneGraphProps = { steps: LaneStep[]; selected?: number; onSelect?: (index: number) => void; models?: WorkflowModels };
export function LaneGraph({ steps, selected, onSelect, models }: LaneGraphProps) {
  const arrow = useId();
  const caption = (step: LaneStep) => {
    if (stepUsesSession(step) && models) {
      const found = modelLine(step, models);
      return found.startsWith('模型链：') ? found.slice(4).split('（')[0] : found;
    }
    return `${runText[step.run]}${step.budget ? ` · ${step.budget}` : ''}`;
  };
  const widths = steps.map(step => Math.max(112, 30 + Math.max(step.id.length * 9, caption(step).length * 6)));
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
    <svg role="img" aria-label="主路径与返工" width={total} height={68 + back.length * 17}>
      <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path fill="currentColor" d="M0 0 L6 3 L0 6 Z"/></marker></defs>
      {steps.map((step, index) => {
        const width = widths[index], picked = selected === index;
        return <g key={`${index}-${step.id}`} className={onSelect ? 'wf-graph-node selectable' : 'wf-graph-node'}
          role={onSelect ? 'button' : undefined} tabIndex={onSelect ? 0 : undefined}
          aria-label={onSelect ? `步骤 ${step.id || '未命名'}` : undefined} aria-pressed={onSelect ? picked : undefined}
          transform={`translate(${offset(index)} 18)`} onClick={onSelect ? () => onSelect(index) : undefined}
          onKeyDown={onSelect ? event => key(event, index) : undefined}>
          <rect className="wf-graph-box" width={width} height="46" rx="7"/>
          {step.run === 'session' && <rect width="3" height="46" rx="1.5" className="wf-graph-mark"/>}
          <text x={width / 2} y="20" textAnchor="middle" fontSize="13">{step.id || '未命名'}</text>
          <text x={width / 2} y="36" textAnchor="middle" fontSize="10">{caption(step)}</text>
          {index > 0 && <path className="wf-graph-edge" markerEnd={`url(#${arrow})`} d={`M ${-gap + 2} 23 h ${gap - 8}`}/>}
        </g>;
      })}
      {back.map((link, index) => <path key={index} className="wf-graph-back" strokeDasharray="4 2"
        markerEnd={`url(#${arrow})`} d={`M ${center(link.from) + 10} 64 V ${66 + 17 * index} H ${center(link.to) - 10} V 66`}><title>{link.label}</title></path>)}
    </svg>
    {!!back.length && <small>返工（虚线）：{back.map(link => link.label).join('；')}</small>}
  </div>;
}
