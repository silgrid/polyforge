// The <details> menus' own closing (the rail's 「⋯」, the pane menus, the terminal's 「+」 place, the host menu): focus
// leaving a menu closes it; Esc closes it and puts the focus back on its summary, where a dialog opened next returns it.
import type { FocusEvent, KeyboardEvent } from 'react';

/** Closes `menu` and puts the focus on its summary. */
export function closeMenu(menu: HTMLDetailsElement) {
  menu.open = false;
  menu.querySelector('summary')?.focus({ preventScroll: true });
}

/**
 * The props every such menu spreads on its <details>. Not a hook: it keeps no state, so a menu rendered conditionally
 * (the terminal's, only while connected) spreads it as well.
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
