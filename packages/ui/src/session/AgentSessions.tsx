import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Session } from '@polyforge/contract';
import { placePopoverRight, positionPopoverRight } from '../kit/menu.ts';
import { isPinned } from './model/session-groups.ts';

export type SessionListSection = {
  label: string;
  rows: readonly Session[];
  separatePins?: boolean;
  limit?: number;
};

export type SessionListMore = {
  label: string;
  note?: string;
  onClick: () => void;
};

export type AgentSessionsProps = {
  title: string;
  ariaLabel: string;
  summary: string;
  leading?: ReactNode;
  sections: readonly SessionListSection[];
  more?: SessionListMore;
  anchor: HTMLElement;
  phone: boolean;
  closeIcon: ReactNode;
  renderRow: (row: Session) => ReactNode;
  onClose: (how: 'escape' | 'outside' | 'button') => void;
};

const popoverRightOptions = { gap: 6, maxWidth: 336, maxHeight: 476 };

export function AgentSessions({
  title,
  ariaLabel,
  summary,
  leading,
  sections,
  more,
  anchor,
  phone,
  closeIcon,
  renderRow,
  onClose,
}: AgentSessionsProps) {
  const popup = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  useLayoutEffect(() => {
    const box = popup.current;
    if (!box) return;
    if (!phone) return placePopoverRight(box, anchor, popoverRightOptions);
    box.showPopover();
    return () => {
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [anchor, phone]);

  useLayoutEffect(() => {
    if (!anchor.isConnected || anchor.getClientRects().length === 0) {
      closeRef.current('outside');
      return;
    }
    const box = popup.current;
    if (box && !phone) positionPopoverRight(box, anchor, popoverRightOptions);
  });

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('dialog:modal')) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current('escape');
    };
    const onPointerDown = (event: PointerEvent) => {
      if (phone) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (popup.current?.contains(target) || anchor.contains(target)) return;
      if (target.closest('[data-rail-agent], [data-rail-started], dialog')) return;
      closeRef.current('outside');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, phone]);

  function renderSection({ label, rows, separatePins = false, limit }: SessionListSection) {
    if (!rows.length) return null;
    const collapsed = limit !== undefined && !expanded.has(label) && rows.length > limit;
    const shown = collapsed ? rows.slice(0, limit) : rows;
    return <section key={label} className="rail-agent-group" aria-label={label}>
      <h3>{label}</h3>
      {shown.map((row, at) => <Fragment key={row.id}>
        {separatePins && at > 0 && isPinned(shown[at - 1]!) && !isPinned(row) && <hr className="shell-pins-line" />}
        {renderRow(row)}
      </Fragment>)}
      {collapsed && <button
        type="button"
        className="rail-agent-more"
        onClick={({ currentTarget }) => {
          const section = currentTarget.closest('section');
          flushSync(() => setExpanded(prev => new Set(prev).add(label)));
          section?.querySelectorAll<HTMLElement>('.shell-session-item')[limit]?.querySelector<HTMLElement>('button')?.focus();
        }}
      >
        <span>再看 {rows.length - shown.length} 个</span>
      </button>}
    </section>;
  }

  const head = <header className="rail-agent-pop-head">
    {leading}
    <span className="rail-agent-pop-title"><strong>{title}</strong></span>
    <span className="rail-agent-pop-count">{summary}</span>
    {phone && <button type="button" aria-label="关闭" className="desktop-button desktop-dialog-close" data-kind="icon" data-size="small"
      onClick={() => onClose('button')}>{closeIcon}</button>}
  </header>;

  const body = <div className="rail-agent-list">
    {sections.map(renderSection)}
    {more && <button type="button" className="rail-agent-more" onClick={more.onClick}>
      <span>{more.label}</span>
      {more.note && <small>{more.note}</small>}
    </button>}
  </div>;

  return <div ref={popup} popover="manual" role="dialog" aria-label={ariaLabel}
    className={phone ? 'rail-agent-sheet-layer' : 'rail-agent-pop'}>
    {phone ? <>
      <button type="button" className="rail-agent-scrim" aria-label="收起会话列表" onClick={() => onClose('outside')} />
      <div className="rail-agent-sheet">
        <span className="rail-agent-handle" aria-hidden="true" />
        {head}
        {body}
      </div>
    </> : <>
      {head}
      {body}
    </>}
  </div>;
}
