import type { ReactNode } from 'react';
import { toneVar } from './colors.ts';
import type { ChartTone } from './colors.ts';
import { round1 } from './scale.ts';
import { useChartTipBind } from './Tooltip.tsx';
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
  stack?: boolean;
  showExtra?: boolean;
  format?: (value: number) => string;
}

export function RankBars({
  rows,
  wide = false,
  stack = false,
  showExtra = false,
  format = String,
}: RankBarsProps) {
  const bind = useChartTipBind();
  const top = Math.max(0.0001, ...rows.map(row => row.value ?? 0));

  return (
    <ul className="dash-rank" data-wide={wide || undefined} data-stack={stack || undefined}>
      {rows.map((row, index) => {
        const missed = row.value === null;
        const clickable = !missed && Boolean(row.onClick);
        const Tag = clickable ? 'button' : 'div';
        const barWidth = missed ? '0%' : `${round1(Math.max(0.6, (row.value! / top) * 100))}%`;
        const barStyle = row.color ? { width: barWidth, background: toneVar(row.color) } : { width: barWidth };
        return (
          <li key={row.key ?? `${row.name}-${index}`}>
            <Tag
              type={clickable ? 'button' : undefined}
              className="dash-rank-row"
              data-missed={missed || undefined}
              data-extra={!missed && showExtra ? 'true' : undefined}
              data-clickable={clickable || undefined}
              onClick={clickable ? row.onClick : undefined}
              {...bind(missed ? undefined : row.tip)}
            >
              <span className="dash-rank-name">
                {!missed && row.face}
                <span>{row.name}</span>
              </span>
              {missed ? (
                <small>读取失败</small>
              ) : (
                <>
                  <span className="dash-rank-bar"><i style={barStyle} /></span>
                  <b>{format(row.value!)}</b>
                  {row.extra !== undefined && <small>{row.extra}</small>}
                </>
              )}
            </Tag>
          </li>
        );
      })}
    </ul>
  );
}

export interface MixSegment {
  key?: string;
  label: string;
  value: number;
  color: ChartTone;
  tip?: ChartTip;
  onClick?: () => void;
}

export interface MixBarRow {
  key?: string;
  name: string;
  segments: readonly MixSegment[];
}

export function MixBars({ rows }: { rows: readonly MixBarRow[] }) {
  const bind = useChartTipBind();
  return (
    <div className="dash-mix">
      {rows.map((row, index) => (
        <div key={row.key ?? `${row.name}-${index}`} className="dash-mix-row">
          <span>{row.name}</span>
          <span className="dash-mix-bar">
            {row.segments.filter(seg => seg.value > 0).map((seg, i) => {
              const Tag = seg.onClick ? 'button' : 'span';
              return (
                <Tag
                  key={seg.key ?? `${seg.label}-${i}`}
                  type={seg.onClick ? 'button' : undefined}
                  className="dash-mix-seg"
                  data-clickable={seg.onClick ? 'true' : undefined}
                  aria-label={seg.onClick ? `${row.name} · ${seg.label}` : undefined}
                  style={{ flex: `${seg.value} 1 0`, backgroundColor: toneVar(seg.color) }}
                  onClick={seg.onClick}
                  {...bind(seg.tip)}
                />
              );
            })}
          </span>
        </div>
      ))}
    </div>
  );
}

export type ShareTone = 'done' | 'doing' | 'wait' | 'queued';

export interface ShareBarItem {
  key: string;
  label: string;
  count: number;
  tone: ShareTone;
  pressed?: boolean;
  tip?: ChartTip;
  onClick?: () => void;
}

export function ShareBar({ items }: { items: readonly ShareBarItem[] }) {
  const bind = useChartTipBind();
  const visible = items.filter(item => item.count > 0);
  if (!visible.length) return null;
  return (
    <div className="dash-share" role="group" aria-label="状态分布">
      {visible.map(item => (
        <button
          key={item.key}
          type="button"
          data-s={item.tone}
          style={{ flex: `${item.count} 1 0` }}
          aria-pressed={item.pressed ?? false}
          onClick={item.onClick}
          {...bind(item.tip)}
        >
          <b>{item.count}</b>
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  );
}
