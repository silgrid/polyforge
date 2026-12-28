import { useLayoutEffect, useRef } from 'react';
import type { RefObject, SyntheticEvent } from 'react';
import { roveFocus, useDismiss } from './menu.ts';

/** `focusBack`: the item opens nothing that takes the focus, so it goes back to where the menu was opened. */
export type ContextMenuItem = { label: string; run: () => void; keys?: string; disabled?: boolean; danger?: boolean; title?: string; focusBack?: boolean };

const keep = (event: SyntheticEvent) => event.preventDefault();

/** `at` counts from `bounds`, which the menu stays within; the window without it. */
export function ContextMenu({ at, items, label, className, bounds, opener, keepFocus = false, onClose }: {
  at: { x: number; y: number }; items: readonly ContextMenuItem[]; label: string; className: string;
  bounds?: RefObject<HTMLElement | null>;
  opener?: HTMLElement;
  /** The focus stays where it is, and a phone's soft keyboard with it. */
  keepFocus?: boolean; onClose: (focusBack: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const buttons = () => [...box.current!.querySelectorAll<HTMLButtonElement>('button:enabled')];
  useLayoutEffect(() => {
    const element = box.current!, outer = bounds?.current;
    element.style.left = `${Math.max(4, Math.min(at.x, (outer?.clientWidth ?? window.innerWidth) - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, (outer?.clientHeight ?? window.innerHeight) - element.offsetHeight - 4))}px`;
    if (!keepFocus) buttons()[0]?.focus({ preventScroll: true });
  }, [at, bounds, keepFocus]);
  useDismiss(true, [box, { current: opener ?? null }], how => { if (how !== 'focus') onClose(how === 'escape'); });
  const held = keepFocus ? { onPointerDown: keep, onMouseDown: keep } : {};
  return <div ref={box} className={`shell-group-popover ${className}`} role="menu" aria-label={label} tabIndex={-1}
    onContextMenu={keep} onKeyDown={event => {
      if (roveFocus(event, buttons()) || event.key !== 'Tab') return;
      event.preventDefault();
      onClose(true);
    }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget) && !opener?.contains(event.relatedTarget)) onClose(false);
    }} {...held}>
    {items.map(item => <button key={item.label} type="button" role="menuitem" className="shell-button" disabled={item.disabled} title={item.title}
      data-danger={item.danger || undefined} aria-keyshortcuts={item.keys?.replace('⌘', 'Meta+').replace('Ctrl', 'Control')} onClick={() => {
        onClose(item.focusBack === true);
        item.run();
      }} {...held}><span>{item.label}</span>{item.keys && <kbd aria-hidden="true">{item.keys}</kbd>}</button>)}
  </div>;
}
