import type { CSSProperties, ReactNode, RefObject } from 'react';
import { Button, Loading, ReadError } from '@polyforge/ui/kit/components';
import type { ReadSlice } from '../board.ts';
import { RankBars } from '../charts/index.ts';
import type { RankBarRow } from '../charts/index.ts';

const TABLE_PATH = 'M2.5 3h11v10h-11zM2.5 6.3h11M2.5 9.6h11M6.4 6.3V13';
const CHART_PATH = 'M2.5 2.8v10.4h11M5.4 10.8V7.6m3 3.2V5m3 5.8V6.4';

type TileProps = {
  cols?: number;
  title: string;
  note?: ReactNode;
  side?: ReactNode;
  rows?: boolean;
  kind?: string;
  className?: string;
  sectionRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
};

export function Tile({ cols = 12, title, note, side, rows, kind, className, sectionRef, children }: TileProps) {
  const noteNode = typeof note === 'string' ? (note ? <small>{note}</small> : null) : note;
  return <section
    ref={sectionRef}
    className={className ? `tile ${className}` : 'tile'}
    style={{ '--cols': cols } as CSSProperties}
    data-kind={rows ? 'rows' : kind}
    aria-label={title}
  >
    <header>
      <h2>{title}</h2>
      {noteNode}
      {side && <span className="tile-side">{side}</span>}
    </header>
    <div className="tile-body">{children}</div>
  </section>;
}

export function DeadTile({ label, heading, message, onRetry, action }: {
  label: string;
  heading: string;
  message: string;
  onRetry?: () => void;
  action?: { label: string; onClick: () => void };
}) {
  const button = action ?? (onRetry ? { label: '再试一次', onClick: onRetry } : undefined);
  return <section className="tile dash-dead" style={{ '--cols': 12 } as CSSProperties} aria-label={label}>
    <h2>{heading}</h2>
    <p>{message}</p>
    {button && <Button size="small" onClick={button.onClick}>{button.label}</Button>}
  </section>;
}

export function SliceBody<T>({ slice, what, empty, emptyText, pad, children }: {
  slice: ReadSlice<T>;
  what: string;
  empty?: boolean;
  emptyText?: string;
  pad?: boolean;
  children: ReactNode;
}) {
  const wrap = (node: ReactNode) => (pad ? <div className="dash-pad">{node}</div> : node);
  if (slice.error && !slice.value) return wrap(<ReadError error={slice.error} retry={slice.refresh} what={what} />);
  if (!slice.value && slice.reading) return wrap(<Loading what={what} />);
  if (empty) return <p className="blank">{emptyText}</p>;
  return children;
}

export function ViewToggle({ table, onToggle }: { table: boolean; onToggle: () => void }) {
  const label = table ? '看图' : '看表格';
  return <button type="button" className="card-tool" aria-pressed={table} title={label} aria-label={label} onClick={onToggle}>
    <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={table ? CHART_PATH : TABLE_PATH} />
    </svg>
  </button>;
}

export type MissedItem = { profile: string; name: string; reason: string; refresh?: () => void };

export function MissedRows({ items }: { items: readonly MissedItem[] }) {
  if (items.length === 0) return null;
  return <>
    {items.map(item => <p key={item.profile} className="missed">
      <span><strong>{item.name}</strong>{item.reason}</span>
      {item.refresh && <Button size="small" onClick={item.refresh}>再试一次</Button>}
    </p>)}
  </>;
}

export function Delta({ current, previous, label, good }: { current: number; previous: number; label: string; good?: boolean }) {
  const gap = current - previous;
  const text = gap === 0 ? '一样' : `${gap > 0 ? '多 ' : '少 '}${Math.abs(gap)}`;
  return <span className="dash-delta" data-good={gap && good ? String(gap > 0) : undefined}>
    {label} <b>{text}</b>
  </span>;
}

export function PickedChip({ text, label = '清除筛选', onClear }: { text: string; label?: string; onClear: () => void }) {
  return <span className="picked">
    {text}
    <button type="button" aria-label={label} onClick={onClear}>×</button>
  </span>;
}

export function FailuresSplit({ reasons, worstTitle, worst, className }: {
  reasons: readonly RankBarRow[];
  worstTitle: string;
  worst: readonly RankBarRow[];
  className?: string;
}) {
  return <div className={className ? `dash-why ${className}` : 'dash-why'}>
    <div><RankBars rows={reasons} /></div>
    <div><h3>{worstTitle}</h3><RankBars rows={worst} showExtra /></div>
  </div>;
}
