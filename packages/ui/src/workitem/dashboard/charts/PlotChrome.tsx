import type { KeyboardEvent } from 'react';
import { round1, textWidth, visibleBandIndices } from './scale.ts';
import type { PlotFrame } from './scale.ts';
import type { ChartTip } from './Tooltip.tsx';

export type BindTip = (tip?: ChartTip) => Record<string, unknown>;

export function interactiveProps(label: string, onClick?: () => void) {
  if (!onClick) return {};
  return {
    'data-clickable': 'true',
    tabIndex: 0,
    role: 'button' as const,
    'aria-label': label,
    onClick,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onClick();
    },
  };
}

export function PlotGrid({
  frame,
  format = String,
}: {
  frame: PlotFrame;
  format?: (value: number) => string;
}) {
  return (
    <>
      {frame.ticks.map(value => {
        const y = round1(frame.y(value));
        return (
          <g key={value}>
            <line
              className={value ? 'grid' : 'base'}
              x1={round1(frame.left)}
              x2={round1(frame.right)}
              y1={y}
              y2={y}
            />
            <text className="ax" x={round1(frame.left - 8)} y={round1(y + 4)} textAnchor="end">
              {format(value)}
            </text>
          </g>
        );
      })}
    </>
  );
}

export function BandLabels({
  labels,
  frame,
  height,
}: {
  labels: readonly string[];
  frame: PlotFrame;
  height: number;
}) {
  if (!labels.length) return null;
  const band = frame.wide / labels.length;
  const shown = visibleBandIndices(labels, frame.wide);
  return (
    <>
      {shown.map(index => (
        <text
          key={index}
          className="ax"
          x={round1(frame.left + band * (index + 0.5))}
          y={round1(height - 6)}
          textAnchor="middle"
        >
          {labels[index]}
        </text>
      ))}
    </>
  );
}

export function UnkeptBand({
  left,
  top,
  width,
  height,
  label,
  bind,
}: {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
  bind: BindTip;
}) {
  if (width <= 0 || height <= 0) return null;
  const showText = width > textWidth(label) + 8;
  return (
    <g className="dash-unkept" {...bind({ title: label })}>
      <rect x={round1(left)} y={round1(top)} width={round1(width)} height={round1(height)} />
      {showText && (
        <text className="ax" x={round1(left + width / 2)} y={round1(top + height / 2 + 4)} textAnchor="middle">
          {label}
        </text>
      )}
    </g>
  );
}

export function StepArea({
  steps,
  from,
  now,
  x,
  top,
  bottom,
}: {
  steps: readonly [number, number][];
  from: number;
  now: number;
  x: (ms: number) => number;
  top: number;
  bottom: number;
}) {
  const peak = steps.reduce((best, one) => (one[1] > best[1] ? one : best), steps[0] ?? [from, 0]);
  const scaleTop = Math.max(4, peak[1]) * 1.25;
  const y = (value: number) => bottom - (value / scaleTop) * (bottom - top);
  let path = `M${round1(x(from))} ${round1(y(0))}`;
  for (const [at, count] of steps) {
    path += `H${round1(x(at))}V${round1(y(count))}`;
  }
  const peakX = Math.min(Math.max(x(peak[0]), x(from) + 40), x(now) - 38);
  return (
    <>
      <path className="wash" d={`${path}V${round1(bottom)}z`} fill="var(--c1)" />
      <path className="line" d={path} stroke="var(--c1)" />
      <text className="val" x={round1(peakX)} y={round1(y(peak[1]) - 7)} textAnchor="middle">
        {`最多 ${peak[1]} 个`}
      </text>
    </>
  );
}
