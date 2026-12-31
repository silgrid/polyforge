import type { ReactNode } from 'react';
import { toneVar } from './colors.ts';
import type { ChartTone } from './colors.ts';
import { round1 } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import type { ChartTip } from './Tooltip.tsx';
import './charts.css';

export interface RankBarRow {
  key?: string;
  name: string;
  value: number | null;
  color?: ChartTone;
  extra?: string;
  face?: ReactNode;
  tip?: ChartTip;
  onClick?: () => void;
}

export interface RankBarsProps {
  rows: readonly RankBarRow[];
  wide?: boolean;
  showExtra?: boolean;
  format?: (value: number) => string;
}

export function RankBars({ rows, wide = false, showExtra = false, format = String }: RankBarsProps) {
  const { state, bind } = useChartTip();
  const top = Math.max(0.0001, ...rows.map(row => row.value ?? 0));

  return (
    <>
      <ul className="dash-rank" data-wide={wide || undefined}>
        {rows.map((row, index) => {
          const key = row.key ?? `${row.name}-${index}`;
          if (row.value === null) {
            return (
              <li key={key}>
                <div className="dash-rank-row" data-missed="true">
                  <span className="dash-rank-name"><span>{row.name}</span></span>
                  <small>没读到</small>
                </div>
              </li>
            );
          }
          const width = `${round1(Math.max(0.6, (row.value / top) * 100))}%`;
          const style = row.color ? { width, background: toneVar(row.color) } : { width };
          const Tag = row.onClick ? 'button' : 'div';
          return (
            <li key={key}>
              <Tag
                type={row.onClick ? 'button' : undefined}
                className="dash-rank-row"
                data-extra={showExtra || undefined}
                data-clickable={row.onClick ? 'true' : undefined}
                onClick={row.onClick}
                {...bind(row.tip)}
              >
                <span className="dash-rank-name">{row.face}<span>{row.name}</span></span>
                <span className="dash-rank-bar"><i style={style} /></span>
                <b>{format(row.value)}</b>
                {row.extra !== undefined && <small>{row.extra}</small>}
              </Tag>
            </li>
          );
        })}
      </ul>
      <ChartBubble state={state} />
    </>
  );
}
