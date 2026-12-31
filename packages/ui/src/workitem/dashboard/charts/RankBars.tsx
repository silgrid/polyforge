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
  missedText?: string;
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
  const { state, bind } = useChartTip();
  const top = Math.max(0.0001, ...rows.map(row => row.value ?? 0));

  return (
    <>
      <ul className="dash-rank" data-wide={wide || undefined} data-stack={stack || undefined}>
        {rows.map((row, index) => {
          const key = row.key ?? `${row.name}-${index}`;
          if (row.value === null) {
            return (
              <li key={key}>
                <div className="dash-rank-row" data-missed="true">
                  <span className="dash-rank-name">
                    <span>{row.name}</span>
                  </span>
                  <small>{row.missedText ?? '没读到'}</small>
                </div>
              </li>
            );
          }
          const barWidth = `${round1(Math.max(0.6, (row.value / top) * 100))}%`;
          const barStyle = row.color
            ? { width: barWidth, background: toneVar(row.color) }
            : { width: barWidth };
          const content = (
            <>
              <span className="dash-rank-name">
                {row.face}
                <span>{row.name}</span>
              </span>
              <span className="dash-rank-bar">
                <i style={barStyle} />
              </span>
              <b>{format(row.value)}</b>
              {row.extra !== undefined && <small>{row.extra}</small>}
            </>
          );
          if (row.onClick) {
            return (
              <li key={key}>
                <button
                  type="button"
                  className="dash-rank-row"
                  data-extra={showExtra || undefined}
                  data-clickable="true"
                  onClick={row.onClick}
                  {...bind(row.tip)}
                >
                  {content}
                </button>
              </li>
            );
          }
          return (
            <li key={key}>
              <div className="dash-rank-row" data-extra={showExtra || undefined} {...bind(row.tip)}>
                {content}
              </div>
            </li>
          );
        })}
      </ul>
      <ChartBubble state={state} />
    </>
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
  const { state, bind } = useChartTip();
  return (
    <>
      <div className="dash-mix">
        {rows.map((row, index) => (
          <div key={row.key ?? `${row.name}-${index}`} className="dash-mix-row">
            <span>{row.name}</span>
            <span className="dash-mix-bar">
              {row.segments.filter(seg => seg.value > 0).map((seg, segIndex) => {
                const segKey = seg.key ?? `${seg.label}-${segIndex}`;
                const style = { flex: `${seg.value} 1 0`, background: toneVar(seg.color) };
                if (seg.onClick) {
                  return (
                    <button
                      key={segKey}
                      type="button"
                      className="dash-mix-seg"
                      data-clickable="true"
                      aria-label={`${row.name} · ${seg.label}`}
                      style={style}
                      onClick={seg.onClick}
                      {...bind(seg.tip)}
                    />
                  );
                }
                return <span key={segKey} className="dash-mix-seg" style={style} {...bind(seg.tip)} />;
              })}
            </span>
          </div>
        ))}
      </div>
      <ChartBubble state={state} />
    </>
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

export function ShareBar({ items, label = '状态分布' }: { items: readonly ShareBarItem[]; label?: string }) {
  const { state, bind } = useChartTip();
  const visible = items.filter(item => item.count > 0);
  if (!visible.length) return null;

  return (
    <>
      <div className="dash-share" role="group" aria-label={label}>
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
      <ChartBubble state={state} />
    </>
  );
}
