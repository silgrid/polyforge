import { useRef, type ComponentType } from 'react';
import { menuClosing } from './details-menu.ts';
/** The shell's icon (App.tsx): a plain session's mark and the 「⋯」 menu. */
export type RailIcon = ComponentType<{ name: 'session' | 'more' }>;

/** `checked`: the item turns something on or off, and says how it stands. */
export type RailMenuItem = { label: string; run: () => void; checked?: boolean; disabled?: boolean; danger?: boolean };

/**
 * A row's 「⋯」 menu (a workspace group's, a session's): its items, disabled ones kept in place. Esc or focus
 * leaving it closes it. `button`: its button is the pages' own (ui/Button.tsx), not the shell's.
 */
export function RailMenu({ label, items, icon: Icon, button }: { label: string; items: RailMenuItem[]; icon: RailIcon; button?: boolean }) {
  const ref = useRef<HTMLDetailsElement>(null);
  return <details ref={ref} className="shell-group-menu" {...menuClosing}
    // A list that scrolls would clip the menu of a row near its bottom.
    onToggle={event => { if (event.currentTarget.open) event.currentTarget.lastElementChild!.scrollIntoView({ block: 'nearest' }); }}>
    <summary {...(button ? { className: 'desktop-button', 'data-kind': 'icon' } : { className: 'shell-button shell-icon-button' })} aria-label={label} title={label}><Icon name="more" /></summary>
    <div className="shell-group-popover" role="menu" aria-label={label}>
      {items.map(item => <button key={item.label} type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={item.checked} className="shell-button" disabled={item.disabled}
        data-danger={item.danger || undefined} onClick={() => {
          if (ref.current) ref.current.open = false;
          item.run();
        }}>{item.label}</button>)}
    </div>
  </details>;
}
