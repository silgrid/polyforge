import { toneVar } from './colors.ts';
import type { ChartTone } from './colors.ts';
import './charts.css';

export type LegendKind = 'box' | 'line' | 'dots' | 'hold';

export interface LegendItem {
  label: string;
  color?: ChartTone;
  kind?: LegendKind;
}

export function ChartLegend({ items }: { items: readonly LegendItem[] }) {
  return (
    <span className="dash-legend">
      {items.map((item, index) => {
        const kind = item.kind ?? 'box';
        const style = item.color && kind !== 'dots' && kind !== 'hold'
          ? { background: toneVar(item.color) }
          : undefined;
        return (
          <span key={`${item.label}-${index}`}>
            <i data-kind={kind !== 'box' ? kind : undefined} style={style} aria-hidden="true" />
            {item.label}
          </span>
        );
      })}
    </span>
  );
}

const HEAT_LEVELS: readonly ChartTone[] = ['h1', 'h2', 'h3', 'h4', 'h5'];

export function ScaleKey({ low = '少', high = '多' }: { low?: string; high?: string }) {
  return (
    <span className="dash-scale-key">
      <span>{low}</span>
      {HEAT_LEVELS.map(level => (
        <i key={level} style={{ background: toneVar(level) }} aria-hidden="true" />
      ))}
      <span>{high}</span>
    </span>
  );
}
