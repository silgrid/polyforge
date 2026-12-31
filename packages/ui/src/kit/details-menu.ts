import type { FocusEvent, KeyboardEvent } from 'react';
import { roveFocus } from './menu.ts';

export function closeMenu(menu: HTMLDetailsElement) {
  menu.open = false;
  menu.querySelector('summary')?.focus({ preventScroll: true });
}

export const menuClosing = {
  onBlur(event: FocusEvent<HTMLDetailsElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  },
  onKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    const menu = event.currentTarget;
    if (!menu.open || roveFocus(event, [...menu.querySelectorAll<HTMLElement>('button:enabled')]) || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu(menu);
  },
};
