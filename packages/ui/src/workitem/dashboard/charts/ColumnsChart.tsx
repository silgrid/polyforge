import type { MouseEvent } from 'react';
import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandPlot } from './PlotChrome.tsx';
import { round1, roundedTopPath } from './scale.ts';
import type { ChartTip } from './Tooltip.tsx';
import './charts.css';

export interface ColumnsChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  height?: number;
  beside?: boolean;
  showValues?: boolean;
  keptSince?: number;
  format?: (value: number) => string;
  axisFormat?: (value: number) => string;
  tipOf?: (row: ChartRow, index: number) => ChartTip;
  onSelect?: (row: ChartRow, index: number) => void;
  onSelectSegment?: (row: ChartRow, index: number, seriesIndex: number) => void;
}

export function ColumnsChart({
  rows,
  series,
  label,
  height = 230,
  beside = false,
  showValues = false,
  keptSince,
  format = String,
  axisFormat,
  tipOf,
  onSelect,
  onSelectSegment,
}: ColumnsChartProps) {
  const totals = rows.map((_, i) => {
    const nums = series.map(one => one.values[i] ?? 0);
    return beside ? Math.max(0, ...nums) : nums.reduce((sum, n) => sum + n, 0);
  });
  const max = Math.max(1, ...totals) * (showValues ? 1.1 : 1);

  return (
    <BandPlot
      rows={rows}
      series={series}
      label={label}
      height={height}
      max={max}
      keptSince={keptSince}
      format={format}
      axisFormat={axisFormat}
      skipLeadingNullZones
      tipOf={tipOf}
      onSelect={onSelect}
      renderZone={(rowIndex, { frame, band, cells, xAt }) => {
        const thick = Math.min(24, Math.max(3, band * (beside ? 0.7 : 0.58)));
        const mid = xAt(rowIndex);
        const rowCells = cells[rowIndex]!;
        const topIndex = series.reduce((top, _, s) => ((rowCells[s]!.value ?? 0) > 0 ? s : top), -1);
        let base = 0;

        return (
          <>
            {series.map((one, sIndex) => {
              const value = rowCells[sIndex]!.value ?? 0;
              if (!value) return null;
              const fill = toneVar(one.color);
              const segProps = onSelectSegment ? {
                'data-series': one.name,
                onClick: (event: MouseEvent<SVGElement>) => {
                  event.stopPropagation();
                  onSelectSegment(rows[rowIndex]!, rowIndex, sIndex);
                },
              } : {};
              if (beside) {
                const each = (thick - 2 * (series.length - 1)) / series.length;
                const x = mid - thick / 2 + sIndex * (each + 2);
                const y = frame.y(value);
                return <path key={one.name} d={roundedTopPath(x, y, each, frame.bottom - y, 4)} fill={fill} {...segProps} />;
              }
              const y = frame.y(base + value);
              const high = Math.max(1, frame.y(base) - y - (base > 0 ? 2 : 0));
              base += value;
              if (sIndex === topIndex) {
                return <path key={one.name} d={roundedTopPath(mid - thick / 2, y, thick, high, 4)} fill={fill} {...segProps} />;
              }
              return (
                <rect
                  key={one.name}
                  x={round1(mid - thick / 2)}
                  y={round1(y)}
                  width={round1(thick)}
                  height={round1(high)}
                  fill={fill}
                  {...segProps}
                />
              );
            })}
            {showValues && totals[rowIndex]! > 0 && (
              <text className="val" x={round1(mid)} y={round1(frame.y(totals[rowIndex]!) - 6)} textAnchor="middle">
                {format(totals[rowIndex]!)}
              </text>
            )}
          </>
        );
      }}
    />
  );
}
