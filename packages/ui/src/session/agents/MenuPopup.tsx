import type { ReactNode } from 'react';
import { MenuPopup as KitMenuPopup } from '../../kit/MenuPopup.tsx';
import type { AgentsIcon } from './agents.ts';
import './agent-menu.css';

export function MenuPopup({ anchor, label, onClose, children }: {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode;
}) {
  return <KitMenuPopup anchor={anchor} label={label} className="agent-menu" onClose={onClose}>{children}</KitMenuPopup>;
}

export function MenuRow({ icon: Icon, name, title, note, run, expanded }: {
  icon?: AgentsIcon; name: 'session' | 'agent' | 'folder' | 'settings'; title: string; note?: string; run?: () => void; expanded?: boolean;
}) {
  return <button type="button" role="menuitem" className="shell-button" aria-expanded={expanded} disabled={!run} onClick={run}>
    {Icon && <Icon name={name} />}<span><strong>{title}</strong>{note && <small>{note}</small>}</span></button>;
}
