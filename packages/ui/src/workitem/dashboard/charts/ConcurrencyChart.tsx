import { HourAxis, PlotBox, StepStrip } from './PlotChrome.tsx';
import { ceilToHour, round1 } from './scale.ts';
import { useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const HOUR_MS = 3_600_000;

export interface ConcurrencyItem { id?: string; start: number; end: number }

export interface ConcurrencyChartProps<T extends ConcurrencyItem = ConcurrencyItem> {
  intervals: readonly T[];
  from: number;
  now: number;
  width?: number;
  height?: number;
  label?: string;
  onSelect?: (at: number, active: T[]) => void;
}

export function ConcurrencyChart<T extends ConcurrencyItem = ConcurrencyItem>({
  intervals, from, now, width: fixedWidth, height = 150, label = '今天同时在跑几个', onSelect,
}: ConcurrencyChartProps<T>) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();
  const to = Math.max(from + HOUR_MS, ceilToHour(now));
  const left = 6;
  const right = Math.max(left + 20, width - 6);
  const bottom = height - 24;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);
  const every = width < 420 ? 3 : (to - from) / HOUR_MS < 9 ? 1 : 2;

  return (
    <PlotBox boxRef={ref} width={width} height={height} label={label} tip={state}>
      <line className="base" x1={left} x2={round1(right)} y1={bottom} y2={bottom} />
      <StepStrip spans={intervals} from={from} to={to} now={now} x={x} top={8} bottom={bottom} bind={bind} onSelect={onSelect} />
      <HourAxis from={from} to={to} every={every} left={left} right={right} labelY={height - 6} x={x} />
    </PlotBox>
  );
}
