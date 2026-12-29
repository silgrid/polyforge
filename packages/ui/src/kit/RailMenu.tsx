import { useRef, type ComponentType } from 'react';
import { menuClosing } from './details-menu.ts';
import { CheckIcon } from './ui/icons.tsx';

export type RailIcon = ComponentType<{ name: 'session' | 'more' | 'pin' }>;

export type RailMenuItem = { label: string; run: () => void; checked?: boolean; disabled?: boolean; danger?: boolean };

export function RailMenu({ label, items, icon: Icon, button, onOpen }: { label: string; items: RailMenuItem[]; icon: RailIcon; button?: boolean; onOpen?: () => void }) {
  const ref = useRef<HTMLDetailsElement>(null);
  return <details ref={ref} className="shell-group-menu" {...menuClosing}
    onToggle={event => {
      if (!event.currentTarget.open) return;
      event.currentTarget.lastElementChild!.scrollIntoView({ block: 'nearest' });
      onOpen?.();
    }}>
    <summary {...(button ? { className: 'desktop-button', 'data-kind': 'icon' } : { className: 'shell-button shell-icon-button' })} aria-label={label} title={label}><Icon name="more" /></summary>
    <div className="shell-group-popover" role="menu" aria-label={label}>
      {items.map(item => <button key={item.label} type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={item.checked} className="shell-button" disabled={item.disabled}
        data-danger={item.danger || undefined} onClick={() => {
          if (ref.current) ref.current.open = false;
          item.run();
        }}>{item.label}{item.checked && <CheckIcon />}</button>)}
    </div>
  </details>;
}
