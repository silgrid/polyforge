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
        const showFill = item.color && kind !== 'dots' && kind !== 'hold';
        return (
          <span key={`${item.label}-${index}`}>
            <i
              data-kind={kind !== 'box' ? kind : undefined}
              style={showFill ? { background: toneVar(item.color!) } : undefined}
              aria-hidden="true"
            />
            {item.label}
          </span>
        );
      })}
    </span>
  );
}
