import { chartCells, resolveUnkeptCount, unkeptText } from './buckets.ts';
import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandLabels, interactiveProps, PlotGrid, UnkeptBand } from './PlotChrome.tsx';
import { createFrame, round1, roundedTopPath } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

export interface ColumnsChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  width?: number;
  height?: number;
  beside?: boolean;
  showValues?: boolean;
  unkeptCount?: number;
  unkeptBefore?: number;
  unkeptLabel?: string;
  format?: (value: number) => string;
  axisFormat?: (value: number) => string;
  onSelect?: (row: ChartRow, index: number) => void;
  canSelect?: (row: ChartRow, index: number) => boolean;
}

export function ColumnsChart({
  rows,
  series,
  label,
  width: fixedWidth,
  height = 230,
  beside = false,
  showValues = false,
  unkeptCount,
  unkeptBefore,
  unkeptLabel,
  format = String,
  axisFormat,
  onSelect,
  canSelect,
}: ColumnsChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();

  if (!rows.length) return null;

  const gap = resolveUnkeptCount(rows, unkeptCount, unkeptBefore);
  const cells = chartCells(rows, series, { format, unkeptCount: gap });
  const totals = rows.map((_, i) => {
    const nums = cells[i]!.map(cell => cell.value ?? 0);
    return beside ? Math.max(0, ...nums) : nums.reduce((sum, n) => sum + n, 0);
  });
  const maxVal = Math.max(1, ...totals) * (showValues ? 1.1 : 1);
  const frame = createFrame({ width, height, axisFormat: axisFormat ?? format }, maxVal);
  const band = frame.wide / rows.length;
  const thick = Math.min(24, Math.max(3, band * (beside ? 0.7 : 0.58)));
  const gapWord = unkeptLabel ?? (unkeptBefore !== undefined ? unkeptText(unkeptBefore) : '此前没记');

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
        {rows.map((row, rowIndex) => {
          if (rowIndex < gap) return null;
          const mid = frame.left + band * (rowIndex + 0.5);
          const rowCells = cells[rowIndex]!;
          const positive = series
            .map((one, sIndex) => ({ one, sIndex, value: rowCells[sIndex]!.value ?? 0 }))
            .filter(entry => entry.value > 0);
          const topIndex = positive.at(-1)?.sIndex ?? -1;
          let stackedBase = 0;

          const title = row.title ?? row.label;
          const tip = {
            title,
            rows: series.map((one, sIndex) => ({
              tone: one.color,
              label: one.name,
              value: rowCells[sIndex]!.text,
            })),
          };
          const clickable = Boolean(onSelect) && (canSelect ? canSelect(row, rowIndex) : totals[rowIndex]! > 0);

          return (
            <g
              key={rowIndex}
              className="zone"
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
              {series.map((one, sIndex) => {
                const value = rowCells[sIndex]!.value ?? 0;
                if (!value) return null;
                const fill = toneVar(one.color);
                if (beside) {
                  const each = (thick - 2 * (series.length - 1)) / series.length;
                  const x = mid - thick / 2 + sIndex * (each + 2);
                  const y = frame.y(value);
                  return (
                    <path
                      key={one.name}
                      d={roundedTopPath(x, y, each, frame.bottom - y, 4)}
                      fill={fill}
                    />
                  );
                }
                const y = frame.y(stackedBase + value);
                const rawHigh = frame.y(stackedBase) - y;
                const segmentGap = stackedBase > 0 ? 2 : 0;
                const high = Math.max(1, rawHigh - segmentGap);
                stackedBase += value;
                if (sIndex === topIndex) {
                  return (
                    <path
                      key={one.name}
                      d={roundedTopPath(mid - thick / 2, y, thick, high, 4)}
                      fill={fill}
                    />
                  );
                }
                return (
                  <rect
                    key={one.name}
                    x={round1(mid - thick / 2)}
                    y={round1(y)}
                    width={round1(thick)}
                    height={round1(high)}
                    fill={fill}
                  />
                );
              })}
              {showValues && totals[rowIndex]! > 0 && (
                <text className="val" x={round1(mid)} y={round1(frame.y(totals[rowIndex]!) - 6)} textAnchor="middle">
                  {format(totals[rowIndex]!)}
                </text>
              )}
            </g>
          );
        })}
        <BandLabels labels={rows.map(row => row.label)} frame={frame} height={height} />
      </svg>
      <ChartBubble state={state} />
    </div>
  );
}
