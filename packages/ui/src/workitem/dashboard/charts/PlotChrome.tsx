import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { clockText } from '../../../kit/format.ts';
import { chartCells, leadingNullBuckets, unkeptText } from './buckets.ts';
import type { ChartCell, ChartRow, ChartSeries } from './buckets.ts';
import {
  concurrencySteps, createFrame, hourTicks, round1, textWidth, visibleBandIndices, ZONE_MS,
} from './scale.ts';
import type { PlotFrame, TimeSpan } from './scale.ts';
import { useChartTipBind } from './Tooltip.tsx';
import type { BindTip, ChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';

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

export function PlotSvg({ boxRef, width, height, label, children }: {
  boxRef: RefObject<HTMLDivElement | null>;
  width: number;
  height: number;
  label: string;
  children: ReactNode;
}) {
  const w = round1(width);
  const h = round1(height);
  return (
    <div ref={boxRef} className="dash-plot-box">
      <svg className="dash-plot" viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="group" aria-label={label}>
        {children}
      </svg>
    </div>
  );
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

export function BandLabels({ labels, frame, height }: {
  labels: readonly string[]; frame: PlotFrame; height: number;
}) {
  if (!labels.length) return null;
  const band = frame.wide / labels.length;
  return (
    <>
      {visibleBandIndices(labels, frame.wide).map(index => (
        <text key={index} className="ax" x={round1(frame.left + band * (index + 0.5))} y={round1(height - 6)}
          textAnchor="middle">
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

function UnkeptBand({ left, top, width, height, label, bind }: {
  left: number; top: number; width: number; height: number; label: string; bind: BindTip;
}) {
  if (width <= 0 || height <= 0) return null;
  return (
    <g className="dash-unkept" {...bind(label ? { title: label } : undefined)}>
      <rect x={round1(left)} y={round1(top)} width={round1(width)} height={round1(height)} />
      {label && width > textWidth(label) + 8 && (
        <text className="ax" x={round1(left + width / 2)} y={round1(top + height / 2 + 4)} textAnchor="middle">
          {label}
        </text>
      )}
    </g>
  );
}

export interface BandPlotContext {
  frame: PlotFrame;
  band: number;
  cells: ChartCell[][];
  xAt: (index: number) => number;
}

interface BandPlotProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  height: number;
  max: number;
  padRight?: number;
  keptSince?: number;
  format?: (value: number) => string;
  axisFormat?: (value: number) => string;
  zoneClass?: string;
  skipLeadingNullZones?: boolean;
  tipOf?: (row: ChartRow, index: number) => ChartTip;
  onSelect?: (row: ChartRow, index: number) => void;
  renderBody?: (ctx: BandPlotContext) => ReactNode;
  renderZone?: (rowIndex: number, ctx: BandPlotContext) => ReactNode;
}

export function BandPlot({
  rows, series, label, height, max, padRight, keptSince, format = String, axisFormat,
  zoneClass = 'zone', skipLeadingNullZones = false, tipOf, onSelect, renderBody, renderZone,
}: BandPlotProps) {
  const { ref, width } = usePlotWidth();
  const bind = useChartTipBind();
  if (!rows.length || !series.length) return null;

  const gap = leadingNullBuckets(rows.length, series);
  const cells = chartCells(rows, series, format);
  const axisFmt = axisFormat ?? format;
  const frame = createFrame(width, height, max, axisFmt, padRight);
  const band = frame.wide / rows.length;
  const xAt = (index: number) => frame.left + band * (index + 0.5);
  const ctx: BandPlotContext = { frame, band, cells, xAt };
  const gapWord = keptSince !== undefined ? unkeptText(keptSince) : '';

  return (
    <PlotSvg boxRef={ref} width={width} height={height} label={label}>
      <PlotGrid frame={frame} format={axisFmt} />
      <UnkeptBand left={frame.left} top={frame.top} width={band * gap} height={frame.bottom - frame.top}
        label={gapWord} bind={bind} />
      {renderBody?.(ctx)}
      {rows.map((row, rowIndex) => {
        if (skipLeadingNullZones && rowIndex < gap) return null;
        const rowCells = cells[rowIndex]!;
        const title = row.title ?? row.label;
        const tip = tipOf?.(row, rowIndex) ?? {
          title,
          rows: series.map((one, s) => ({ tone: one.color, label: one.name, value: rowCells[s]!.text })),
        };
        const hasData = rowCells.some(cell => (cell.value ?? 0) > 0);
        const onClick = onSelect && hasData ? () => onSelect(row, rowIndex) : undefined;
        return (
          <g key={rowIndex} className={zoneClass} {...bind(tip)} {...interactiveProps(title, onClick)}>
            <rect className="hit" x={round1(frame.left + band * rowIndex)} y={round1(frame.top)}
              width={round1(band)} height={round1(frame.bottom - frame.top)} />
            {renderZone?.(rowIndex, ctx)}
          </g>
        );
      })}
      <BandLabels labels={rows.map(row => row.label)} frame={frame} height={height} />
    </PlotSvg>
  );
}

export function StepArea({ spans, from, now, x, top, bottom }: {
  spans: readonly TimeSpan[]; from: number; now: number; x: (ms: number) => number; top: number; bottom: number;
}) {
  const steps = concurrencySteps(spans, from, now);
  const peak = steps.reduce((best, one) => (one[1] > best[1] ? one : best), steps[0] ?? [from, 0]);
  const scaleTop = Math.max(4, peak[1]) * 1.25;
  const y = (value: number) => bottom - (value / scaleTop) * (bottom - top);
  let path = `M${round1(x(from))} ${round1(y(0))}`;
  for (const [at, count] of steps) path += `H${round1(x(at))}V${round1(y(count))}`;
  const peakX = Math.min(Math.max(x(peak[0]), x(from) + 40), x(now) - 38);
  return (
    <>
      <path className="wash" d={`${path}V${round1(bottom)}z`} fill="var(--chart-1)" />
      <path className="line" d={path} stroke="var(--chart-1)" />
      <text className="val" x={round1(peakX)} y={round1(y(peak[1]) - 7)} textAnchor="middle">
        {`最多 ${peak[1]} 个`}
      </text>
    </>
  );
}

export function SlotZones<T extends TimeSpan>({ spans, from, to, now, x, top, bottom, crossBottom, onSelect }: {
  spans: readonly T[]; from: number; to: number; now: number; x: (ms: number) => number;
  top: number; bottom: number; crossBottom?: number; onSelect?: (at: number, active: T[]) => void;
}) {
  const bind = useChartTipBind();
  const zones: { start: number; end: number; at: number; active: T[] }[] = [];
  for (let slot = from; slot < now; slot += ZONE_MS) {
    const at = Math.min(slot + ZONE_MS / 2, now);
    zones.push({
      start: slot,
      end: Math.min(slot + ZONE_MS, to),
      at,
      active: spans.filter(span => span.start <= at && span.end >= at),
    });
  }
  return (
    <>
      {zones.map(zone => {
        const clock = clockText(zone.at);
        const tip = {
          title: clock,
          rows: [{ tone: 'c1' as const, label: '同时在跑', value: `${zone.active.length} 个` }],
        };
        const onClick = onSelect && zone.active.length ? () => onSelect(zone.at, zone.active) : undefined;
        const cx = round1(x(zone.at));
        const hitW = round1(Math.max(1, x(zone.end) - x(zone.start)));
        return (
          <g key={zone.start} className="zone zone-line" {...bind(tip)}
            {...interactiveProps(`${clock} 在跑的`, onClick)}>
            <rect className="hit" x={round1(x(zone.start))} y={top} width={hitW} height={bottom - top} />
            <line className="cross" x1={cx} x2={cx} y1={top} y2={crossBottom ?? bottom} />
          </g>
        );
      })}
    </>
  );
}
