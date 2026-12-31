import { Fragment, useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode, SyntheticEvent } from 'react';
import type { Session } from '@polyforge/contract';
import { placePopoverRight } from '../kit/menu.ts';
import { isPinned } from './model/session-groups.ts';
import type { AgentGroup } from './model/session-groups.ts';

export type AgentSessionsProps = {
  group: AgentGroup;
  anchor: HTMLElement;
  phone: boolean;
  closeIcon: ReactNode;
  renderRow: (row: Session) => ReactNode;
  onMore: () => void;
  onClose: (how: 'escape' | 'outside' | 'button') => void;
};

function summaryText(group: AgentGroup) {
  const parts = [
    group.duty.length > 0 && `${group.duty.length} 个值守`,
    group.live.length > 0 && `${group.live.length} 在跑`,
    group.recentTotal > 0 && `${group.recentTotal} 做完`,
  ].filter(Boolean);
  return parts.join(' · ') || `${group.total} 个会话`;
}

function stopPropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

export function AgentSessions({ group, anchor, phone, closeIcon, renderRow, onMore, onClose }: AgentSessionsProps) {
  const popup = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const box = popup.current;
    if (!box) return;
    if (!phone) return placePopoverRight(box, anchor, { gap: 6, maxWidth: 336, maxHeight: 476 });
    box.showPopover();
    return () => {
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [anchor, phone]);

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
      if (target.closest('[data-rail-agent], dialog')) return;
      closeRef.current('outside');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, phone]);

  function onPopupKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    closeRef.current('escape');
  }

  function renderSection(label: string, rows: readonly Session[], separatePins = false) {
    if (!rows.length) return null;
    return <section className="rail-agent-group" aria-label={label}>
      <h3>{label}</h3>
      {rows.map((row, at) => <Fragment key={row.id}>
        {separatePins && at > 0 && isPinned(rows[at - 1]!) && !isPinned(row) && <hr className="shell-pins-line" />}
        {renderRow(row)}
      </Fragment>)}
    </section>;
  }

  const head = <header className="rail-agent-pop-head">
    <span className="rail-agent-face" data-face={[...group.name][0]} data-own={!group.builtin || undefined} aria-hidden="true" />
    <span className="rail-agent-pop-title"><strong>{group.name}</strong></span>
    <span className="rail-agent-pop-count">{summaryText(group)}</span>
    {phone && <button type="button" aria-label="关闭" className="desktop-button desktop-dialog-close" data-kind="icon" data-size="small"
      onClick={() => onClose('button')}>{closeIcon}</button>}
  </header>;

  const body = <div className="rail-agent-list">
    {renderSection('值守', group.duty)}
    {renderSection('在跑', group.live)}
    {renderSection('最近', group.recent, true)}
    {group.hasMore && <button type="button" className="rail-agent-more" onClick={onMore}>
      <span>更多</span>
      <small>去大盘看全部 {group.total} 条 ›</small>
    </button>}
  </div>;

  if (phone) {
    return <div ref={popup} popover="manual" role="dialog" aria-label={`${group.name}的会话`} className="rail-agent-sheet-layer"
      onKeyDown={onPopupKeyDown} onTouchStart={stopPropagation} onTouchMove={stopPropagation} onWheel={stopPropagation}>
      <button type="button" className="rail-agent-scrim" aria-label="收起会话列表" onClick={() => onClose('outside')} />
      <div className="rail-agent-sheet">
        <span className="rail-agent-handle" aria-hidden="true" />
        {head}
        {body}
      </div>
    </div>;
  }

  return <div ref={popup} popover="manual" role="dialog" aria-label={`${group.name}的会话`} className="rail-agent-pop"
    onKeyDown={onPopupKeyDown} onTouchStart={stopPropagation} onTouchMove={stopPropagation} onWheel={stopPropagation}>
    {head}
    {body}
  </div>;
}
