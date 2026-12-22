import { useId } from 'react';
import type { KeyboardEvent } from 'react';
import { effortLabel, harnessFacts, isCandidateHarness, type LaneStep } from '@polyforge/contract';
import { candidateName } from '../kit/model-label.ts';
import { runText, stepModel, stepUsesSession } from './model.ts';
import type { WorkflowModels } from './types.ts';
import './graph.css';
export type LaneGraphProps = { steps: LaneStep[]; selected?: number; onSelect?: (index: number) => void; models?: WorkflowModels };
type CaptionLine = { text: string; title?: string };
/** A session step's models one per line, first choice on top: the harness and the model's name, the full candidate in the title. */
function captionLines(step: LaneStep, models?: WorkflowModels): CaptionLine[] {
  if (!stepUsesSession(step) || !models) return [{ text: `${runText[step.run]}${step.budget ? ` · ${step.budget}` : ''}` }];
  const found = stepModel(step, models);
  if (found.kind === 'unknown') return [{ text: '模型未知', title: found.text }];
  if (found.kind !== 'models') return [{ text: '未配置模型' }];
  return found.models.map(candidate => {
    const harness = candidate.slice(0, candidate.indexOf(':')), { name, effort } = candidateName(candidate);
    return { title: candidate, text: [isCandidateHarness(harness) ? harnessFacts[harness].displayName : harness, name,
      effort && `思考 ${effortLabel(effort)}`].filter(Boolean).join(' · ') };
  });
}
export function LaneGraph({ steps, selected, onSelect, models }: LaneGraphProps) {
  const arrow = useId();
  const captions = steps.map(step => captionLines(step, models));
  const widths = steps.map((step, index) => Math.max(112, 30 + Math.max(step.id.length * 9, ...captions[index].map(line => line.text.length * 6))));
  const rows = Math.max(1, ...captions.map(lines => lines.length)), height = 32 + rows * 14, foot = 18 + height;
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
        const width = widths[index], picked = selected === index, lines = captions[index], top = (rows - lines.length) * 7;
        return <g key={`${index}-${step.id}`} className={onSelect ? 'wf-graph-node selectable' : 'wf-graph-node'}
          role={onSelect ? 'button' : undefined} tabIndex={onSelect ? 0 : undefined}
          aria-label={onSelect ? `步骤 ${step.id || '未命名'}` : undefined} aria-pressed={onSelect ? picked : undefined}
          transform={`translate(${offset(index)} 18)`} onClick={onSelect ? () => onSelect(index) : undefined}
          onKeyDown={onSelect ? event => key(event, index) : undefined}>
          <rect className="wf-graph-box" width={width} height={height} rx="7"/>
          {step.run === 'session' && <rect width="3" height={height} rx="1.5" className="wf-graph-mark"/>}
          <text x={width / 2} y={top + 20} textAnchor="middle" fontSize="13">{step.id || '未命名'}</text>
          {lines.map((line, row) => <text key={row} x={width / 2} y={top + 36 + row * 14} textAnchor="middle" fontSize="10">
            {line.title && <title>{line.title}</title>}{line.text}</text>)}
          {index > 0 && <path className="wf-graph-edge" markerEnd={`url(#${arrow})`} d={`M ${-gap + 2} ${height / 2} h ${gap - 8}`}/>}
        </g>;
      })}
      {back.map((link, index) => <path key={index} className="wf-graph-back" strokeDasharray="4 2"
        markerEnd={`url(#${arrow})`} d={`M ${center(link.from) + 10} ${foot} V ${foot + 2 + 17 * index} H ${center(link.to) - 10} V ${foot + 2}`}><title>{link.label}</title></path>)}
    </svg>
    {!!back.length && <small>返工（虚线）：{back.map(link => link.label).join('；')}</small>}
  </div>;
}
