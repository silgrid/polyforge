import { chartCells, resolveUnkeptCount, unkeptText } from './buckets.ts';
import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandLabels, interactiveProps, PlotGrid, UnkeptBand } from './PlotChrome.tsx';
import { createFrame, linePath, round1, textWidth } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

export interface LinesChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  width?: number;
  height?: number;
  showNames?: boolean;
  unkeptCount?: number;
  unkeptBefore?: number;
  unkeptLabel?: string;
  format?: (value: number) => string;
  axisFormat?: (value: number) => string;
  onSelect?: (row: ChartRow, index: number) => void;
  canSelect?: (row: ChartRow, index: number) => boolean;
}

function adjustEndLabels(positions: number[], bottom: number): number[] {
  const ends = [...positions];
  if (ends.length === 2 && Math.abs(ends[0]! - ends[1]!) < 16) {
    const mid = (ends[0]! + ends[1]!) / 2;
    const upper = ends[0]! <= ends[1]! ? 0 : 1;
    ends[upper] = mid - 8;
    ends[1 - upper] = mid + 8;
  }
  const over = Math.max(...ends, 0) - bottom;
  return over > 0 ? ends.map(y => y - over) : ends;
}

export function LinesChart({
  rows,
  series,
  label,
  width: fixedWidth,
  height = 230,
  showNames = true,
  unkeptCount,
  unkeptBefore,
  unkeptLabel,
  format = String,
  axisFormat,
  onSelect,
  canSelect,
}: LinesChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();

  if (!rows.length || !series.length) return null;

  const gap = resolveUnkeptCount(rows, unkeptCount, unkeptBefore);
  const cells = chartCells(rows, series, { format, unkeptCount: gap });
  const numericValues = cells.flatMap(row => row.map(cell => cell.value ?? 0));
  const padRight = showNames ? Math.max(...series.map(one => textWidth(one.name))) + 14 : 8;
  const frame = createFrame({ width, height, padRight, axisFormat: axisFormat ?? format }, Math.max(1, ...numericValues));
  const band = frame.wide / rows.length;
  const xAt = (index: number) => frame.left + band * (index + 0.5);
  const gapWord = unkeptLabel ?? (unkeptBefore !== undefined ? unkeptText(unkeptBefore) : '此前没记');

  const seriesPoints = series.map((_, sIndex) => {
    const segments: [number, number][][] = [];
    let current: [number, number][] = [];
    for (let i = 0; i < rows.length; i++) {
      const cell = cells[i]![sIndex]!;
      if (cell.unkept || cell.value === null) {
        if (current.length) {
          segments.push(current);
          current = [];
        }
        continue;
      }
      current.push([xAt(i), frame.y(cell.value)]);
    }
    if (current.length) segments.push(current);
    return segments;
  });

  const endPoints = seriesPoints.map(segments => segments.at(-1)?.at(-1));
  const rawEndY = endPoints.map(point => (point ? point[1] + 4 : frame.bottom));
  const endY = adjustEndLabels(rawEndY, frame.bottom);

  return (
    <div ref={ref} className="dash-plot-box">
      <svg
        className="dash-plot"
        viewBox={`0 0 ${round1(width)} ${round1(height)}`}
        width={round1(width)}
        height={round1(height)}
        role="group"
        aria-label={label}
      >
        <PlotGrid frame={frame} format={axisFormat ?? format} />
        <UnkeptBand
          left={frame.left}
          top={frame.top}
          width={band * gap}
          height={frame.bottom - frame.top}
          label={gapWord}
          bind={bind}
        />
        {series.map((one, sIndex) => {
          const segments = seriesPoints[sIndex]!;
          const end = endPoints[sIndex];
          const color = toneVar(one.color);
          return (
            <g key={one.name}>
              {series.length === 1 && segments.map((pts, segIndex) => {
                if (pts.length < 2) return null;
                const first = pts[0]!;
                const last = pts.at(-1)!;
                const wash = `${linePath(pts)}L${round1(last[0])} ${round1(frame.bottom)}L${round1(first[0])} ${round1(frame.bottom)}z`;
                return <path key={segIndex} className="wash" d={wash} fill={color} />;
              })}
              {segments.map((pts, segIndex) => (
                <path key={segIndex} className="line" d={linePath(pts)} stroke={color} />
              ))}
              {end && <circle className="dot" cx={round1(end[0])} cy={round1(end[1])} r={4} fill={color} />}
              {showNames && end && (
                <text className="ax" x={round1(end[0] + 10)} y={round1(endY[sIndex]!)}>
                  {one.name}
                </text>
              )}
            </g>
          );
        })}
        {rows.map((row, rowIndex) => {
          const rowCells = cells[rowIndex]!;
          const title = row.title ?? row.label;
          const tip = {
            title,
            rows: series.map((one, sIndex) => ({
              tone: one.color,
              label: one.name,
              value: rowCells[sIndex]!.text,
            })),
          };
          const hasAny = rowCells.some(cell => (cell.value ?? 0) > 0);
          const clickable = Boolean(onSelect) && (canSelect ? canSelect(row, rowIndex) : hasAny);
          const cx = round1(xAt(rowIndex));
          return (
            <g
              key={rowIndex}
              className="zone zone-line"
              {...bind(tip)}
              {...interactiveProps(title, clickable ? () => onSelect?.(row, rowIndex) : undefined)}
            >
              <rect
                className="hit"
                x={round1(frame.left + band * rowIndex)}
                y={round1(frame.top)}
                width={round1(band)}
                height={round1(frame.bottom - frame.top)}
              />
              <line className="cross" x1={cx} x2={cx} y1={round1(frame.top)} y2={round1(frame.bottom)} />
              {series.map((one, sIndex) => {
                const cell = rowCells[sIndex]!;
                if (cell.unkept || cell.value === null) return null;
                return (
                  <circle
                    key={one.name}
                    className="dot spot"
                    cx={cx}
                    cy={round1(frame.y(cell.value))}
                    r={4}
                    fill={toneVar(one.color)}
                  />
                );
              })}
            </g>
          );
        })}
        <BandLabels labels={rows.map(row => row.label)} frame={frame} height={height} />
      </svg>
      <ChartBubble state={state} />
    </div>
  );
}
