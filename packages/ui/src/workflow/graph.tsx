import { useId } from 'react';
import type { LaneStep } from '@polyforge/contract';

export function LaneGraph({ steps }: { steps: LaneStep[] }) {
  const arrow = useId();
  const width = Math.max(120, ...steps.map(step => 25 + step.id.length * 9));
  const spacing = width + 40;
  const center = (index: number) => 6 + index * spacing + width / 2;
  const back = steps.flatMap((step, i) => (step.back ?? []).map(target => ({
    from: i, to: steps.findIndex(s => s.id === target), label: `${step.id} → ${target}`,
  }))).filter(link => link.to >= 0);
  return <div style={{ overflowX: 'auto' }}>
    <svg role="img" aria-label="主路径与返工" width={spacing * steps.length} height={66 + back.length * 17}>
      <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
        <path fill="currentColor" d="M0 0 L6 3 L0 6 Z"/>
      </marker></defs>
      {steps.map(({ id, run }, i) => <g key={i} transform={`translate(${center(i)} 27)`}>
        <rect x={-width / 2} y={-21} width={width} height={42} rx={7} stroke="currentColor" fill="none"/>
        <text textAnchor="middle" fill="currentColor" fontSize="14" y="-2">{id}</text>
        <text textAnchor="middle" fill="currentColor" fontSize="11" y="13">{run}</text>
        {i > 0 && <path stroke="currentColor" markerEnd={`url(#${arrow})`} d={`M ${-width / 2 - 40} 0 h 38`}/>}
      </g>)}
      {back.map(({ from, to, label }, i) => <path key={i} stroke="currentColor" strokeDasharray="4 2"
        fill="none" markerEnd={`url(#${arrow})`} d={`M ${center(from) + 12} 48 V ${63 + 17 * i} H ${center(to) - 12} V 50`}>
        <title>{label}</title>
      </path>)}
    </svg>
    {!!back.length && <small>返工（虚线）：{back.map(link => link.label).join('；')}</small>}
  </div>;
}
