import { chartCells, unkeptLeadingCount, unkeptText } from './buckets.ts';
import type { ChartRow, ChartSeries } from './buckets.ts';
import { toneVar } from './colors.ts';
import { BandLabels, interactiveProps, PlotBox, PlotGrid, UnkeptBand } from './PlotChrome.tsx';
import { createFrame, round1, roundedTopPath } from './scale.ts';
import { useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

export interface ColumnsChartProps {
  rows: readonly ChartRow[];
  series: readonly ChartSeries[];
  label: string;
  width?: number;
  height?: number;
  showValues?: boolean;
  since?: number;
  format?: (value: number) => string;
  onSelect?: (row: ChartRow, index: number) => void;
}

export function ColumnsChart({
  rows, series, label, width: fixedWidth, height = 230, showValues = false, since, format = String, onSelect,
}: ColumnsChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();
  if (!rows.length) return null;

  const gap = unkeptLeadingCount(rows, since);
  const cells = chartCells(rows, series, format, since);
  const totals = rows.map((_, i) => cells[i]!.reduce((sum, cell) => sum + (cell.value ?? 0), 0));
  const frame = createFrame(width, height, Math.max(1, ...totals) * (showValues ? 1.1 : 1), format);
  const band = frame.wide / rows.length;
  const thick = Math.min(24, Math.max(3, band * 0.58));

  return (
    <PlotBox boxRef={ref} width={width} height={height} label={label} tip={state}>
      <PlotGrid frame={frame} format={format} />
      {since !== undefined && (
        <UnkeptBand left={frame.left} top={frame.top} width={band * gap} height={frame.bottom - frame.top} label={unkeptText(since)} bind={bind} />
      )}
      {rows.map((row, rowIndex) => {
        if (rowIndex < gap) return null;
        const mid = frame.left + band * (rowIndex + 0.5);
        const rowCells = cells[rowIndex]!;
        const topIndex = series.reduce((top, _, s) => ((rowCells[s]!.value ?? 0) > 0 ? s : top), -1);
        const title = row.title ?? row.label;
        const tip = { title, rows: series.map((one, s) => ({ tone: one.color, label: one.name, value: rowCells[s]!.text })) };
        const onClick = onSelect && totals[rowIndex]! > 0 ? () => onSelect(row, rowIndex) : undefined;
        let base = 0;

        return (
          <g key={rowIndex} className="zone" {...bind(tip)} {...interactiveProps(title, onClick)}>
            <rect className="hit" x={round1(frame.left + band * rowIndex)} y={round1(frame.top)} width={round1(band)} height={round1(frame.bottom - frame.top)} />
            {series.map((one, sIndex) => {
              const value = rowCells[sIndex]!.value ?? 0;
              if (!value) return null;
              const y = frame.y(base + value);
              const high = Math.max(1, frame.y(base) - y - (base > 0 ? 2 : 0));
              base += value;
              const fill = toneVar(one.color);
              return sIndex === topIndex
                ? <path key={one.name} d={roundedTopPath(mid - thick / 2, y, thick, high, 4)} fill={fill} />
                : <rect key={one.name} x={round1(mid - thick / 2)} y={round1(y)} width={round1(thick)} height={round1(high)} fill={fill} />;
            })}
            {showValues && totals[rowIndex]! > 0 && (
              <text className="val" x={round1(mid)} y={round1(frame.y(totals[rowIndex]!) - 6)} textAnchor="middle">{format(totals[rowIndex]!)}</text>
            )}
          </g>
        );
      })}
      <BandLabels labels={rows.map(row => row.label)} frame={frame} height={height} />
    </PlotBox>
  );
}
