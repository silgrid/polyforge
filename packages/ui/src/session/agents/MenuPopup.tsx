import type { ReactNode } from 'react';
import { MenuPopup as KitMenuPopup } from '../../kit/MenuPopup.tsx';
import type { AgentsIcon } from './agents.ts';
import './agent-menu.css';

export function MenuPopup({ anchor, label, onClose, children }: {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode;
}) {
  return <KitMenuPopup anchor={anchor} label={label} className="agent-menu" onClose={onClose}>{children}</KitMenuPopup>;
}

type MenuRowProps = {
  icon?: AgentsIcon;
  name: 'session' | 'agent' | 'folder' | 'settings';
  title: string;
  tags?: ReactNode;
  note?: string;
  run?: () => void;
  expanded?: boolean;
};

export function MenuRow({ icon: Icon, name, title, tags, note, run, expanded }: MenuRowProps) {
  return <button type="button" role="menuitem" className="shell-button" aria-expanded={expanded} disabled={!run} onClick={run}>
    {Icon && <Icon name={name} />}<span>
      <span className="agent-menu-title"><strong>{title}</strong>{tags}</span>
      {note && <small>{note}</small>}
    </span></button>;
}
