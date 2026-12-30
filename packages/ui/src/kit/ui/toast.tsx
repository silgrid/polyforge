import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import '../desktop-surfaces.css';

export type ToastTone = 'info' | 'error';
export type ToastOptions = { tone?: ToastTone; durationMs?: number; action?: { label: string; run: () => void } };
type Toast = Omit<ToastOptions, 'tone' | 'durationMs'> & { id: number; message: string; tone: ToastTone; durationMs: number };

let current: Toast | undefined;
let sequence = 0;
const listeners = new Set<() => void>();
const publish = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const dismiss = (id: number) => {
  if (current?.id !== id) return;
  current = undefined;
  publish();
};

export function toast(message: string, { tone = 'info', durationMs = 4200, action }: ToastOptions = {}) {
  current = { id: ++sequence, message, tone, durationMs, action };
  publish();
}

export function ToastHost() {
  const item = useSyncExternalStore(subscribe, () => current, () => undefined);
  return <div className="desktop-toast-host" aria-live="polite">{item && <ToastMessage key={item.id} item={item} />}</div>;
}

function ToastMessage({ item }: { item: Toast }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showPopover();
    const at = element.getBoundingClientRect();
    const inputs = [...document.querySelectorAll('[data-slide="input"]')].filter(input => input.checkVisibility({ visibilityProperty: true }))
      .map(input => input.getBoundingClientRect()).filter(({ left, right, top, bottom }) => left < at.right && right > at.left && top < at.bottom && bottom > at.top);
    if (inputs.length) element.style.marginBottom = `${at.bottom - Math.min(...inputs.map(({ top }) => top)) + 8}px`;
    return () => { if (element.matches(':popover-open')) element.hidePopover(); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => dismiss(item.id), item.durationMs);
    return () => clearTimeout(timer);
  }, [item]);
  return <div ref={ref} popover="manual" className="desktop-toast" data-tone={item.tone}
    role={item.tone === 'error' ? 'alert' : 'status'}>{item.message}{item.action && <button type="button" className="shell-button"
    onClick={() => { dismiss(item.id); item.action!.run(); }}>{item.action.label}</button>}</div>;
}
