import { useEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, ReactNode } from 'react';

export function RailFlyout({ label, icon, hold = false, children }: {
  label: string; icon: ReactNode; hold?: boolean; children: (close: () => void) => ReactNode;
}) {
  const [top, setTop] = useState<number>();
  const root = useRef<HTMLDivElement>(null);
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
    if (hold) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(close, 300);
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      closeSoon();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !open || hold) return;
    event.stopPropagation();
    button.current?.focus();
    close();
  };

  useEffect(() => {
    if (hold) {
      window.clearTimeout(timer.current);
      return;
    }
    if (!open) return;
    const node = root.current;
    if (node && !node.matches(':hover') && !node.contains(document.activeElement)) {
      closeSoon();
    }
  }, [hold]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return <div ref={root} className="shell-fold-card" onPointerEnter={show} onPointerLeave={closeSoon}
    onFocus={show} onBlur={handleBlur} onKeyDown={handleKeyDown}>
    <button ref={button} type="button" className="shell-button shell-icon-button" aria-label={label} aria-expanded={open}
      onClick={() => open ? close() : show()}>{icon}</button>
    {open && <div className="shell-flyout" role="group" aria-label={label} style={{ top: Math.max(8, Math.min(top, window.innerHeight - 240)) }}>
      {children(close)}</div>}
  </div>;
}
