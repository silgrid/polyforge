import { clockText } from './buckets.ts';
import { interactiveProps, StepArea } from './PlotChrome.tsx';
import { ceilToHour, concurrencySteps, hourTicks, round1 } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const HOUR_MS = 3_600_000;
const ZONE_MS = 20 * 60_000;

export interface ConcurrencyItem {
  id?: string;
  start: number;
  end: number;
}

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
  intervals,
  from,
  now,
  width: fixedWidth,
  height = 150,
  label = '今天同时在跑几个',
  onSelect,
}: ConcurrencyChartProps<T>) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();

  const to = Math.max(from + HOUR_MS, ceilToHour(now));
  const left = 6;
  const right = Math.max(left + 20, width - 6);
  const bottom = height - 24;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);
  const steps = concurrencySteps(intervals, from, now);
  const hours = (to - from) / HOUR_MS;
  const every = width < 420 ? 3 : hours < 9 ? 1 : 2;
  const ticks = hourTicks(from, to, every);

  const zones: { start: number; end: number; at: number; active: T[] }[] = [];
  for (let slot = from; slot < now; slot += ZONE_MS) {
    const end = Math.min(slot + ZONE_MS, to);
    const at = Math.min(slot + ZONE_MS / 2, now);
    const active = intervals.filter(item => item.start <= at && item.end >= at);
    zones.push({ start: slot, end, at, active });
  }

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
        <line className="base" x1={left} x2={round1(right)} y1={bottom} y2={bottom} />
        <StepArea steps={steps} from={from} now={now} x={x} top={8} bottom={bottom} />
        {zones.map(zone => {
          const clock = clockText(zone.at);
          const tip = {
            title: clock,
            rows: [{ tone: 'c1' as const, label: '同时在跑', value: `${zone.active.length} 个` }],
          };
          const clickable = Boolean(onSelect) && zone.active.length > 0;
          return (
            <g
              key={zone.start}
              className="zone zone-line"
              {...bind(tip)}
              {...interactiveProps(`${clock} 在跑的`, clickable ? () => onSelect?.(zone.at, zone.active) : undefined)}
            >
              <rect
                className="hit"
                x={round1(x(zone.start))}
                y={8}
                width={round1(Math.max(1, x(zone.end) - x(zone.start)))}
                height={bottom - 8}
              />
              <line className="cross" x1={round1(x(zone.at))} x2={round1(x(zone.at))} y1={8} y2={bottom} />
            </g>
          );
        })}
        {ticks.map(t => {
          const tx = x(t);
          const anchor = tx < left + 18 ? 'start' : tx > right - 18 ? 'end' : 'middle';
          return (
            <text key={t} className="ax" x={round1(tx)} y={round1(height - 6)} textAnchor={anchor}>
              {clockText(t)}
            </text>
          );
        })}
      </svg>
      <ChartBubble state={state} />
    </div>
  );
}
