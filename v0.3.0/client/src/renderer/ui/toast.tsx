import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import '../desktop-surfaces.css';

export type ToastTone = 'info' | 'error';
export type ToastOptions = { tone?: ToastTone; durationMs?: number };
type Toast = { id: number; message: string; tone: ToastTone; durationMs: number };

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

/** Shows one transient message at the bottom right (4.2s by default); a newer message replaces it. Needs one mounted <ToastHost />. */
export function toast(message: string, { tone = 'info', durationMs = 4200 }: ToastOptions = {}) {
  current = { id: ++sequence, message, tone, durationMs };
  publish();
}

/** Mount once per window. The live region stays in the page; each message opens in the top layer, above open dialogs. */
export function ToastHost() {
  const item = useSyncExternalStore(subscribe, () => current, () => undefined);
  return <div className="desktop-toast-host" aria-live="polite">{item && <ToastMessage key={item.id} item={item} />}</div>;
}

function ToastMessage({ item }: { item: Toast }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showPopover();
    return () => { if (element.matches(':popover-open')) element.hidePopover(); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => dismiss(item.id), item.durationMs);
    return () => clearTimeout(timer);
  }, [item]);
  return <div ref={ref} popover="manual" className="desktop-toast" data-tone={item.tone}
    role={item.tone === 'error' ? 'alert' : 'status'}>{item.message}</div>;
}
