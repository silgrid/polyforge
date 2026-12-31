import { round1 } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import type { ChartTip } from './Tooltip.tsx';
import './charts.css';

export type RecentTickState = 'done' | 'failed' | 'running' | 'waiting' | 'stopped' | 'broken';

export interface RecentTick {
  key?: string;
  duration: number;
  state: RecentTickState;
  tip?: ChartTip;
}

export interface RecentTicksProps {
  items: readonly RecentTick[];
  label?: string;
}

export function RecentTicks({ items, label = '最近几次' }: RecentTicksProps) {
  const { state, bind } = useChartTip();
  const max = Math.max(1, ...items.map(item => item.duration));

  return (
    <>
      <span className="dash-ticks" role="group" aria-label={label}>
        {items.map((item, index) => {
          const percent = round1(20 + (Math.max(0, item.duration) / max) * 80);
          return (
            <i
              key={item.key ?? index}
              data-state={item.state}
              style={{ height: `${percent}%` }}
              {...bind(item.tip)}
            />
          );
        })}
      </span>
      <ChartBubble state={state} />
    </>
  );
}
