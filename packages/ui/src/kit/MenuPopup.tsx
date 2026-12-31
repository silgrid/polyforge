import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { placePopover, roveFocus } from './menu.ts';
import './menu-popup.css';

export type MenuPopupProps = {
  id?: string;
  anchor: HTMLElement;
  label: string;
  className?: string;
  prefer?: 'below';
  align?: 'end';
  onClose: (reason?: 'escape') => void;
  children: ReactNode;
};

export function MenuPopup({ id, anchor, label, className, prefer, align, onClose, children }: MenuPopupProps) {
  const popup = useRef<HTMLDivElement>(null);
  const items = () => [...popup.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled')];
  useLayoutEffect(() => {
    const close = placePopover(popup.current!, anchor, { gap: 4, maxWidth: 260, maxHeight: 520, prefer, align });
    items()[0]?.focus({ preventScroll: true });
    return close;
  }, [anchor, prefer, align]);
  const classes = className ? `pane-new-session-menu ${className}` : 'pane-new-session-menu';
  return <div ref={popup} id={id} popover="auto" role="menu" aria-label={label} className={classes}
    onKeyDown={event => {
      if (event.key !== 'Escape') return void roveFocus(event, items());
      event.preventDefault();
      event.stopPropagation();
      onClose('escape');
    }}
    onToggle={event => {
      if (event.newState === 'closed') onClose();
    }}>{children}</div>;
}
