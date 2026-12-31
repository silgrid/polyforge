import { round1 } from './scale.ts';
import { useChartTipBind } from './Tooltip.tsx';
import type { ChartTip } from './Tooltip.tsx';
import './charts.css';

export type RecentTickState = 'done' | 'failed' | 'running' | 'waiting' | 'stopped' | 'broken';

export interface RecentTick {
  key?: string;
  duration: number;
  state: RecentTickState;
  tip?: ChartTip;
}

export function RecentTicks({ items }: { items: readonly RecentTick[] }) {
  const bind = useChartTipBind();
  const max = Math.max(1, ...items.map(item => item.duration));
  return (
    <span className="dash-ticks" role="group" aria-label="最近几次">
      {items.map((item, index) => (
        <i
          key={item.key ?? index}
          data-state={item.state}
          style={{ height: `${round1(20 + (item.duration / max) * 80)}%` }}
          {...bind(item.tip)}
        />
      ))}
    </span>
  );
}
