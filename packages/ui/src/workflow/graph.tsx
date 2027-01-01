import { useId } from 'react';
import type { LaneStep, LaneTrialRow } from '@polyforge/contract';
import { budgetText } from '@polyforge/ui/kit/browser';
import { runText } from './model.ts';
import './graph.css';
export type LaneGraphProps = { steps: LaneStep[]; trial?: LaneTrialRow; backLabel?: string };
type CaptionLine = { text: string; title?: string };
type Reached = { state: 'reached' | 'stopped' | 'unreached'; text: string };
function reached(step: LaneStep, trial: LaneTrialRow): Reached {
  if (trial.status === 'fail' && trial.at === step.id) return { state: 'stopped', text: '停在这里' };
  const times = trial.steps.filter(id => id === step.id).length;
  return times ? { state: 'reached', text: times > 1 ? `走了 ${times} 次` : '走到了' } : { state: 'unreached', text: '' };
}
function captionLines(step: LaneStep, mark?: Reached): CaptionLine[] {
  const budget = budgetText(step.budget);
  return [{ text: `${runText(step)}${budget ? ` · ${budget}` : ''}` }, ...(mark ? [{ text: mark.text }] : [])];
}
export function LaneGraph({ steps, trial, backLabel = '返工' }: LaneGraphProps) {
  const arrow = useId();
  const marks = steps.map(step => trial && reached(step, trial));
  const captions = steps.map((step, index) => captionLines(step, marks[index]));
  const widths = steps.map((step, index) => Math.max(112, 30 + Math.max(
    step.id.length * 9,
    ...captions[index].map(line => line.text.length * 6),
  )));
  const rows = Math.max(1, ...steps.map((_, index) => captions[index].length));
  const height = 32 + rows * 14, foot = 18 + height;
  const gap = 34, offset = (index: number) => 8 + widths.slice(0, index).reduce((sum, width) => sum + width + gap, 0);
  const center = (index: number) => offset(index) + widths[index] / 2;
  const back = steps.flatMap((step, index) => (step.back ?? []).map(target => ({
    from: index, to: steps.findIndex(item => item.id === target), label: `${step.id || '未命名'} → ${target}`,
  }))).filter(link => link.to >= 0);
  const total = Math.max(140, offset(steps.length - 1) + (widths.at(-1) ?? 0) + 8);
  return <div className="wf-graph-scroll">
    <svg role="img" aria-label={`主路径与${backLabel}`} width={total} height={foot + 4 + back.length * 17}>
      <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path fill="currentColor" d="M0 0 L6 3 L0 6 Z"/></marker></defs>
      {steps.map((step, index) => {
        const width = widths[index], lines = captions[index];
        const top = (rows - lines.length) * 7;
        return <g key={`${index}-${step.id}`} className="wf-graph-node" data-trial={marks[index]?.state} transform={`translate(${offset(index)} 18)`}>
          <rect className="wf-graph-box" width={width} height={height} rx="7"/>
          {step.run === 'session' && <rect width="3" height={height} rx="1.5" className="wf-graph-mark"/>}
          <text x={width / 2} y={top + 20} textAnchor="middle" fontSize="13">{step.id || '未命名'}</text>
          {lines.map((line, row) => <text key={row} x={width / 2} y={top + 36 + row * 14} textAnchor="middle" fontSize="10">
            {line.title && <title>{line.title}</title>}{line.text}</text>)}
          {index > 0 && <path className="wf-graph-edge" markerEnd={`url(#${arrow})`} d={`M ${-gap + 2} ${height / 2} h ${gap - 8}`}/>}
        </g>;
      })}
      {back.map((link, index) => <path key={index} className="wf-graph-back" strokeDasharray="4 2"
        markerEnd={`url(#${arrow})`} d={`M ${center(link.from) + 10} ${foot} V ${foot + 12 + 17 * index} H ${center(link.to) - 10} V ${foot + 1}`}><title>{link.label}</title></path>)}
    </svg>
    {!!back.length && <small>{backLabel}（虚线）：{back.map(link => link.label).join('；')}</small>}
  </div>;
}
