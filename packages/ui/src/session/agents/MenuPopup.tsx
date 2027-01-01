import type { ReactNode } from 'react';
import { MenuPopup as KitMenuPopup, MenuRow } from '../../kit/MenuPopup.tsx';
import './agent-menu.css';

export { MenuRow };

export function MenuPopup({ anchor, label, onClose, children }: {
  anchor: HTMLElement; label: string; onClose: () => void; children: ReactNode;
}) {
  return <KitMenuPopup anchor={anchor} label={label} className="agent-menu" onClose={onClose}>{children}</KitMenuPopup>;
}
