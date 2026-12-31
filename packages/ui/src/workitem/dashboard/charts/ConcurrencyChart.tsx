import { HourAxis, PlotSvg, SlotZones, StepArea } from './PlotChrome.tsx';
import { ceilToHour, HOUR_MS, round1 } from './scale.ts';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const CHART_HEIGHT = 150;

export interface ConcurrencyItem {
  id?: string;
  start: number;
  end: number;
}

export interface ConcurrencyChartProps<T extends ConcurrencyItem = ConcurrencyItem> {
  intervals: readonly T[];
  from: number;
  now: number;
  onSelect?: (at: number, active: T[]) => void;
}

export function ConcurrencyChart<T extends ConcurrencyItem = ConcurrencyItem>({
  intervals,
  from,
  now,
  onSelect,
}: ConcurrencyChartProps<T>) {
  const { ref, width } = usePlotWidth();
  const to = ceilToHour(now);
  const left = 6;
  const right = width - 6;
  const bottom = CHART_HEIGHT - 24;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);
  const every = width < 420 ? 3 : (to - from) / HOUR_MS < 9 ? 1 : 2;

  return (
    <PlotSvg boxRef={ref} width={width} height={CHART_HEIGHT} label="今天同时在跑几个">
      <line className="base" x1={left} x2={round1(right)} y1={bottom} y2={bottom} />
      <StepArea spans={intervals} from={from} now={now} x={x} top={8} bottom={bottom} />
      <SlotZones spans={intervals} from={from} to={to} now={now} x={x} top={8} bottom={bottom} onSelect={onSelect} />
      <HourAxis from={from} to={to} every={every} left={left} right={right} labelY={CHART_HEIGHT - 6} x={x} />
    </PlotSvg>
  );
}
