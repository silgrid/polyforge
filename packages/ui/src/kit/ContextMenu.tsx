import { useLayoutEffect, useRef } from 'react';
import type { RefObject, SyntheticEvent } from 'react';
import { roveFocus, useDismiss } from './menu.ts';

export type ContextMenuItem = { label: string; run: () => void; keys?: string; disabled?: boolean; danger?: boolean; title?: string; focusBack?: boolean };

const keep = (event: SyntheticEvent) => event.preventDefault();

export function ContextMenu({ at, items, label, className, bounds, opener, keepFocus = false, onClose }: {
  at: { x: number; y: number }; items: readonly ContextMenuItem[]; label: string; className: string;
  bounds?: RefObject<HTMLElement | null>;
  opener?: HTMLElement;
  keepFocus?: boolean; onClose: (focusBack: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const buttons = () => [...box.current!.querySelectorAll<HTMLButtonElement>('button:enabled')];
  useLayoutEffect(() => box.current!.showPopover(), []);
  useLayoutEffect(() => {
    const element = box.current!;
    const rect = bounds?.current?.getBoundingClientRect();
    const right = rect ? Math.min(rect.right, window.innerWidth) : window.innerWidth;
    const bottom = rect ? Math.min(rect.bottom, window.innerHeight) : window.innerHeight;
    element.style.left = `${Math.max(4, Math.min(at.x, right - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(at.y, bottom - element.offsetHeight - 4))}px`;
    if (!keepFocus) buttons()[0]?.focus({ preventScroll: true });
  }, [at, bounds, keepFocus]);
  useDismiss(true, [box, { current: opener ?? null }], how => { if (how !== 'focus') onClose(how === 'escape'); });
  const held = keepFocus ? { onPointerDown: keep, onMouseDown: keep } : {};
  return <div ref={box} popover="manual" className={`shell-group-popover ${className}`} role="menu" aria-label={label} tabIndex={-1}
    onToggle={event => { if (event.newState === 'closed') onClose(false); }}
    onContextMenu={keep}
    onKeyDown={event => {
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
