import { linePath, round1 } from './scale.ts';
import './charts.css';

export interface SparklineProps {
  values: readonly number[];
  label: string;
  width?: number;
  height?: number;
}

export function Sparkline({ values, label, width = 76, height = 32 }: SparklineProps) {
  if (!values.length) return null;
  const top = Math.max(1, ...values);
  const step = values.length > 1 ? (width - 8) / (values.length - 1) : 0;
  const points: [number, number][] = values.map((v, i) => [4 + i * step, height - 5 - (v / top) * (height - 10)]);
  const end = points.at(-1)!;
  const d = linePath(points);

  return (
    <svg className="dash-plot" viewBox={`0 0 ${round1(width)} ${round1(height)}`} width={round1(width)} height={round1(height)} role="group" aria-label={label} data-spark="">
      {points.length > 1 && <path className="wash" d={`${d}L${round1(end[0])} ${round1(height)}L4 ${round1(height)}z`} fill="var(--c1)" />}
      {points.length > 1 && <path className="line" d={d} stroke="var(--c1)" />}
      <circle className="dot" cx={round1(end[0])} cy={round1(end[1])} r={4} fill="var(--c1)" />
    </svg>
  );
}
