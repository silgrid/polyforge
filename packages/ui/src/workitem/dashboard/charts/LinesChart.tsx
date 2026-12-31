import { chartCells, unkeptLeadingCount, unkeptText } from './buckets.ts';
import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandLabels, interactiveProps, PlotBox, PlotGrid, UnkeptBand } from './PlotChrome.tsx';
import { createFrame, linePath, round1, textWidth } from './scale.ts';
import { useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

export interface LinesChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  width?: number;
  height?: number;
  showNames?: boolean;
  since?: number;
  format?: (value: number) => string;
  onSelect?: (row: ChartRow, index: number) => void;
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
  rows, series, label, width: fixedWidth, height = 230, showNames = true, since, format = String, onSelect,
}: LinesChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();
  if (!rows.length || !series.length) return null;

  const gap = unkeptLeadingCount(rows, since);
  const cells = chartCells(rows, series, format, since);
  const maxVal = Math.max(1, ...cells.flatMap(row => row.map(cell => cell.value ?? 0)));
  const padRight = showNames ? Math.max(...series.map(one => textWidth(one.name))) + 14 : 8;
  const frame = createFrame(width, height, maxVal, format, padRight);
  const band = frame.wide / rows.length;
  const xAt = (index: number) => frame.left + band * (index + 0.5);

  const seriesPoints = series.map((_, sIndex) =>
    rows.flatMap((__, i) => {
      const cell = cells[i]![sIndex]!;
      return cell.unkept || cell.value === null ? [] : [[xAt(i), frame.y(cell.value)] as [number, number]];
    }),
  );
  const endPoints = seriesPoints.map(points => points.at(-1));
  const endY = adjustEndLabels(endPoints.map(p => (p ? p[1] + 4 : frame.bottom)), frame.bottom);

  return (
    <PlotBox boxRef={ref} width={width} height={height} label={label} tip={state}>
      <PlotGrid frame={frame} format={format} />
      {since !== undefined && (
        <UnkeptBand left={frame.left} top={frame.top} width={band * gap} height={frame.bottom - frame.top} label={unkeptText(since)} bind={bind} />
      )}
      {series.map((one, sIndex) => {
        const pts = seriesPoints[sIndex]!;
        const end = endPoints[sIndex];
        const color = toneVar(one.color);
        const d = linePath(pts);
        return (
          <g key={one.name}>
            {series.length === 1 && pts.length > 1 && (
              <path className="wash" d={`${d}L${round1(end![0])} ${round1(frame.bottom)}L${round1(pts[0]![0])} ${round1(frame.bottom)}z`} fill={color} />
            )}
            {pts.length > 1 && <path className="line" d={d} stroke={color} />}
            {end && <circle className="dot" cx={round1(end[0])} cy={round1(end[1])} r={4} fill={color} />}
            {showNames && end && <text className="ax" x={round1(end[0] + 10)} y={round1(endY[sIndex]!)}>{one.name}</text>}
          </g>
        );
      })}
      {rows.map((row, rowIndex) => {
        const rowCells = cells[rowIndex]!;
        const title = row.title ?? row.label;
        const tip = { title, rows: series.map((one, s) => ({ tone: one.color, label: one.name, value: rowCells[s]!.text })) };
        const onClick = onSelect && rowCells.some(c => (c.value ?? 0) > 0) ? () => onSelect(row, rowIndex) : undefined;
        const cx = round1(xAt(rowIndex));
        return (
          <g key={rowIndex} className="zone zone-line" {...bind(tip)} {...interactiveProps(title, onClick)}>
            <rect className="hit" x={round1(frame.left + band * rowIndex)} y={round1(frame.top)} width={round1(band)} height={round1(frame.bottom - frame.top)} />
            <line className="cross" x1={cx} x2={cx} y1={round1(frame.top)} y2={round1(frame.bottom)} />
            {series.map((one, sIndex) => {
              const cell = rowCells[sIndex]!;
              return cell.unkept || cell.value === null ? null : (
                <circle key={one.name} className="dot spot" cx={cx} cy={round1(frame.y(cell.value))} r={4} fill={toneVar(one.color)} />
              );
            })}
          </g>
        );
      })}
      <BandLabels labels={rows.map(row => row.label)} frame={frame} height={height} />
    </PlotBox>
  );
}
