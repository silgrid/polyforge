import type { KeyboardEvent, ReactNode } from 'react';
import { clockText } from './buckets.ts';
import { concurrencySteps, hourTicks, round1, textWidth, visibleBandIndices } from './scale.ts';
import type { PlotFrame, TimeSpan } from './scale.ts';
import { ChartBubble } from './Tooltip.tsx';
import type { ChartTip, TipState } from './Tooltip.tsx';

const ZONE_MS = 20 * 60_000;
export type BindTip = (tip?: ChartTip) => Record<string, unknown>;

export function PlotBox({
  boxRef,
  width,
  height,
  label,
  tip,
  children,
}: {
  boxRef: React.RefObject<HTMLDivElement | null>;
  width: number;
  height: number;
  label: string;
  tip: TipState | null;
  children: ReactNode;
}) {
  return (
    <div ref={boxRef} className="dash-plot-box">
      <svg className="dash-plot" viewBox={`0 0 ${round1(width)} ${round1(height)}`} width={round1(width)} height={round1(height)} role="group" aria-label={label}>
        {children}
      </svg>
      <ChartBubble state={tip} />
    </div>
  );
}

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

export function PlotGrid({ frame, format = String }: { frame: PlotFrame; format?: (v: number) => string }) {
  return (
    <>
      {frame.ticks.map(value => {
        const y = round1(frame.y(value));
        return (
          <g key={value}>
            <line className={value ? 'grid' : 'base'} x1={round1(frame.left)} x2={round1(frame.right)} y1={y} y2={y} />
            <text className="ax" x={round1(frame.left - 8)} y={round1(y + 4)} textAnchor="end">{format(value)}</text>
          </g>
        );
      })}
    </>
  );
}

export function BandLabels({ labels, frame, height }: { labels: readonly string[]; frame: PlotFrame; height: number }) {
  if (!labels.length) return null;
  const band = frame.wide / labels.length;
  return (
    <>
      {visibleBandIndices(labels, frame.wide).map(index => (
        <text key={index} className="ax" x={round1(frame.left + band * (index + 0.5))} y={round1(height - 6)} textAnchor="middle">
          {labels[index]}
        </text>
      ))}
    </>
  );
}

export function HourAxis({ from, to, every, left, right, labelY, gridTop, gridBottom, x }: {
  from: number; to: number; every: number; left: number; right: number; labelY: number;
  gridTop?: number; gridBottom?: number; x: (ms: number) => number;
}) {
  return (
    <>
      {hourTicks(from, to, every).map(t => {
        const tx = x(t);
        const anchor = tx < left + 18 ? 'start' : tx > right - 18 ? 'end' : 'middle';
        return (
          <g key={t}>
            {gridTop !== undefined && gridBottom !== undefined && (
              <line className="grid" x1={round1(tx)} x2={round1(tx)} y1={gridTop} y2={gridBottom} />
            )}
            <text className="ax" x={round1(tx)} y={round1(labelY)} textAnchor={anchor}>{clockText(t)}</text>
          </g>
        );
      })}
    </>
  );
}

export function UnkeptBand({ left, top, width, height, label, bind }: {
  left: number; top: number; width: number; height: number; label: string; bind: BindTip;
}) {
  if (width <= 0 || height <= 0) return null;
  return (
    <g className="dash-unkept" {...bind({ title: label })}>
      <rect x={round1(left)} y={round1(top)} width={round1(width)} height={round1(height)} />
      {width > textWidth(label) + 8 && (
        <text className="ax" x={round1(left + width / 2)} y={round1(top + height / 2 + 4)} textAnchor="middle">{label}</text>
      )}
    </g>
  );
}

export function StepStrip<T extends TimeSpan>({ spans, from, to, now, x, top, bottom, crossBottom, bind, onSelect }: {
  spans: readonly T[]; from: number; to: number; now: number; x: (ms: number) => number;
  top: number; bottom: number; crossBottom?: number; bind: BindTip; onSelect?: (at: number, active: T[]) => void;
}) {
  const steps = concurrencySteps(spans, from, now);
  const peak = steps.reduce((best, one) => (one[1] > best[1] ? one : best), steps[0] ?? [from, 0]);
  const scaleTop = Math.max(4, peak[1]) * 1.25;
  const y = (value: number) => bottom - (value / scaleTop) * (bottom - top);
  let path = `M${round1(x(from))} ${round1(y(0))}`;
  for (const [at, count] of steps) path += `H${round1(x(at))}V${round1(y(count))}`;
  const peakX = Math.min(Math.max(x(peak[0]), x(from) + 40), x(now) - 38);

  const zones: { start: number; end: number; at: number; active: T[] }[] = [];
  for (let slot = from; slot < now; slot += ZONE_MS) {
    const at = Math.min(slot + ZONE_MS / 2, now);
    zones.push({ start: slot, end: Math.min(slot + ZONE_MS, to), at, active: spans.filter(s => s.start <= at && s.end >= at) });
  }

  return (
    <>
      <path className="wash" d={`${path}V${round1(bottom)}z`} fill="var(--c1)" />
      <path className="line" d={path} stroke="var(--c1)" />
      <text className="val" x={round1(peakX)} y={round1(y(peak[1]) - 7)} textAnchor="middle">{`最多 ${peak[1]} 个`}</text>
      {zones.map(zone => {
        const clock = clockText(zone.at);
        const tip = { title: clock, rows: [{ tone: 'c1' as const, label: '同时在跑', value: `${zone.active.length} 个` }] };
        const onClick = onSelect && zone.active.length ? () => onSelect(zone.at, zone.active) : undefined;
        return (
          <g key={zone.start} className="zone zone-line" {...bind(tip)} {...interactiveProps(`${clock} 在跑的`, onClick)}>
            <rect className="hit" x={round1(x(zone.start))} y={top} width={round1(Math.max(1, x(zone.end) - x(zone.start)))} height={bottom - top} />
            <line className="cross" x1={round1(x(zone.at))} x2={round1(x(zone.at))} y1={top} y2={crossBottom ?? bottom} />
          </g>
        );
      })}
    </>
  );
}
