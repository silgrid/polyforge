import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandPlot } from './PlotChrome.tsx';
import { linePath, round1, textWidth } from './scale.ts';
import './charts.css';

export interface LinesChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  height?: number;
  showNames?: boolean;
  keptSince?: number;
  format?: (value: number) => string;
  axisFormat?: (value: number) => string;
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
  rows,
  series,
  label,
  height = 230,
  showNames = true,
  keptSince,
  format = String,
  axisFormat,
  onSelect,
}: LinesChartProps) {
  const max = Math.max(1, ...series.flatMap(one => one.values.map(v => v ?? 0)));
  const padRight = showNames ? Math.max(...series.map(one => textWidth(one.name))) + 14 : 8;

  return (
    <BandPlot
      rows={rows}
      series={series}
      label={label}
      height={height}
      max={max}
      padRight={padRight}
      keptSince={keptSince}
      format={format}
      axisFormat={axisFormat}
      zoneClass="zone zone-line"
      onSelect={onSelect}
      renderBody={({ frame, cells, xAt }) => {
        const seriesPoints = series.map((_, sIndex) =>
          rows.flatMap((__, i) => {
            const value = cells[i]![sIndex]!.value;
            return value === null ? [] : [[xAt(i), frame.y(value)] as [number, number]];
          }),
        );
        const endPoints = seriesPoints.map(points => points.at(-1));
        const endY = adjustEndLabels(
          endPoints.map(point => (point ? point[1] + 4 : frame.bottom)),
          frame.bottom,
        );

        return (
          <>
            {series.map((one, sIndex) => {
              const pts = seriesPoints[sIndex]!;
              const end = endPoints[sIndex];
              const color = toneVar(one.color);
              const d = linePath(pts);
              const firstX = pts[0] ? round1(pts[0][0]) : 0;
              const endX = end ? round1(end[0]) : 0;
              const bottom = round1(frame.bottom);
              return (
                <g key={one.name}>
                  {series.length === 1 && pts.length > 1 && (
                    <path className="wash" d={`${d}L${endX} ${bottom}L${firstX} ${bottom}z`} fill={color} />
                  )}
                  {pts.length > 1 && <path className="line" d={d} stroke={color} />}
                  {end && <circle className="dot" cx={endX} cy={round1(end[1])} r={4} fill={color} />}
                  {showNames && end && (
                    <text className="ax" x={round1(end[0] + 10)} y={round1(endY[sIndex]!)}>
                      {one.name}
                    </text>
                  )}
                </g>
              );
            })}
          </>
        );
      }}
      renderZone={(rowIndex, { frame, cells, xAt }) => {
        const cx = round1(xAt(rowIndex));
        const rowCells = cells[rowIndex]!;
        return (
          <>
            <line className="cross" x1={cx} x2={cx} y1={round1(frame.top)} y2={round1(frame.bottom)} />
            {series.map((one, sIndex) => {
              const value = rowCells[sIndex]!.value;
              if (value === null) return null;
              return (
                <circle
                  key={one.name}
                  className="dot spot"
                  cx={cx}
                  cy={round1(frame.y(value))}
                  r={4}
                  fill={toneVar(one.color)}
                />
              );
            })}
          </>
        );
      }}
    />
  );
}
