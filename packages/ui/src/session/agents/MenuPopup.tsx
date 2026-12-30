import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { placePopover, roveFocus } from '../../kit/menu.ts';
import type { AgentsIcon } from './agents.ts';
import '../session-panes.css';
import './agent-menu.css';

export function MenuPopup({ anchor, label, onClose, children }: { anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode }) {
  const popup = useRef<HTMLDivElement>(null);
  const items = () => [...popup.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled')];
  useLayoutEffect(() => {
    const close = placePopover(popup.current!, anchor, { gap: 4, maxWidth: 260, maxHeight: 520 });
    items()[0]?.focus({ preventScroll: true });
    return close;
  }, [anchor]);
  return <div ref={popup} popover="auto" role="menu" aria-label={label} className="pane-new-session-menu agent-menu"
    onKeyDown={event => {
      if (event.key !== 'Escape') return void roveFocus(event, items());
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }} onToggle={event => { if (event.newState === 'closed') onClose(); }}>{children}</div>;
}

export function MenuRow({ icon: Icon, name, title, note, run, expanded }: {
  icon?: AgentsIcon; name: 'session' | 'agent' | 'folder' | 'settings'; title: string; note?: string; run?: () => void; expanded?: boolean;
}) {
  return <button type="button" role="menuitem" className="shell-button" aria-expanded={expanded} disabled={!run} onClick={run}>
    {Icon && <Icon name={name} />}<span><strong>{title}</strong>{note && <small>{note}</small>}</span></button>;
}
