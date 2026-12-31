import { toneVar } from './colors.ts';
import type { ChartTone } from './colors.ts';
import './charts.css';

export type LegendKind = 'box' | 'line' | 'dots' | 'hold';
export interface LegendItem { label: string; color?: ChartTone; kind?: LegendKind }

export function ChartLegend({ items }: { items: readonly LegendItem[] }) {
  return (
    <span className="dash-legend">
      {items.map((item, index) => {
        const kind = item.kind ?? 'box';
        const style = item.color && kind !== 'dots' && kind !== 'hold' ? { background: toneVar(item.color) } : undefined;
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
