import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export function RailFlyout({ label, icon, hold = false, children }: { label: string; icon: ReactNode; hold?: boolean; children: (close: () => void) => ReactNode }) {
  const [top, setTop] = useState<number>();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<number>(undefined);
  const suppressed = useRef(false);
  const held = useRef(hold);
  held.current = hold;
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
    if (held.current) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { if (!held.current) close(); }, 300);
  };
  useEffect(() => {
    if (hold) {
      window.clearTimeout(timer.current);
      return;
    }
    if (!open) return;
    const node = root.current;
    if (node && !node.matches(':hover') && !node.contains(document.activeElement)) closeSoon();
  }, [hold]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <div ref={root} className="shell-fold-card" onPointerEnter={show} onPointerLeave={closeSoon}
    onFocus={() => { if (!suppressed.current) show(); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) closeSoon(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open || held.current) return;
      event.stopPropagation();
      close();
      suppressed.current = true;
      button.current?.focus();
      suppressed.current = false;
    }}>
    <button ref={button} type="button" className="shell-button shell-icon-button" aria-label={label} aria-expanded={open}
      onClick={() => open ? close() : show()}>{icon}</button>
    {open && <div className="shell-flyout" role="group" aria-label={label} style={{ top: Math.max(8, Math.min(top, window.innerHeight - 240)) }}>
      {children(close)}</div>}
  </div>;
}
