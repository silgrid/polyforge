import { linePath, round1 } from './scale.ts';
import './charts.css';

export interface SparklineProps {
  values: readonly number[];
  label: string;
  big?: boolean;
}

export function Sparkline({ values, label, big = false }: SparklineProps) {
  if (!values.length) return null;
  const width = big ? 132 : 76;
  const height = big ? 44 : 32;
  const top = Math.max(1, ...values);
  const step = values.length > 1 ? (width - 8) / (values.length - 1) : 0;
  const points: [number, number][] = values.map((v, i) => [
    4 + i * step,
    height - 5 - (v / top) * (height - 10),
  ]);
  const end = points.at(-1)!;
  const d = linePath(points);

  return (
    <svg
      className="dash-plot"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="group"
      aria-label={label}
      data-spark=""
    >
      {points.length > 1 && (
        <path className="wash" d={`${d}L${round1(end[0])} ${height}L4 ${height}z`} fill="var(--chart-1)" />
      )}
      {points.length > 1 && <path className="line" d={d} stroke="var(--chart-1)" />}
      <circle className="dot" cx={round1(end[0])} cy={round1(end[1])} r={4} fill="var(--chart-1)" />
    </svg>
  );
}
