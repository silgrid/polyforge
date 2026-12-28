// For the <details> menus. Esc puts the focus back on the menu's summary, where a dialog opened next returns it.
import type { FocusEvent, KeyboardEvent } from 'react';

export function closeMenu(menu: HTMLDetailsElement) {
  menu.open = false;
  menu.querySelector('summary')?.focus({ preventScroll: true });
}

/**
 * Spread on a menu's <details>. Not a hook: it keeps no state, so a menu rendered conditionally (the terminal's, only
 * while connected) spreads it as well.
 */
export const menuClosing = {
  onBlur(event: FocusEvent<HTMLDetailsElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  },
  onKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    if (event.key !== 'Escape' || !event.currentTarget.open) return;
    event.preventDefault();
    closeMenu(event.currentTarget);
  },
};
