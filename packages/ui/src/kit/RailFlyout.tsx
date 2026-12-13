import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * One of the folded rail's three card buttons and its flyout beside the strip: the pointer over the button, its focus or a
 * press opens it; it closes a moment after the pointer leaves both, so the pointer can cross the gap into it; Esc closes.
 */
export function RailFlyout({ label, icon, children }: { label: string; icon: ReactNode; children: (close: () => void) => ReactNode }) {
  const [top, setTop] = useState<number>();
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<number>(undefined);
  const open = top !== undefined;
  const show = () => {
    window.clearTimeout(timer.current);
    setTop(button.current?.getBoundingClientRect().top ?? 0);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    setTop(undefined);
  };
  const closeSoon = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(close, 300);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <div className="shell-fold-card" onPointerEnter={show} onPointerLeave={closeSoon} onFocus={show}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) closeSoon(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return;
      event.stopPropagation();
      close();
      button.current?.focus();
    }}>
    <button ref={button} type="button" className="shell-button shell-icon-button" aria-label={label} aria-expanded={open}
      onClick={() => open ? close() : show()}>{icon}</button>
    {open && <div className="shell-flyout" role="group" aria-label={label} style={{ top: Math.max(8, Math.min(top, window.innerHeight - 240)) }}>
      {children(close)}</div>}
  </div>;
}
