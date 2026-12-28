import { useEffect, useLayoutEffect, useRef } from 'react';
import type { DependencyList } from 'react';

const shown = () => document.visibilityState === 'visible';

export function usePoll(read: (signal: AbortSignal) => unknown, everyMs: number | undefined, deps: DependencyList, now = true) {
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const run = async () => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      try { await latest.current(controller.signal); } catch {} finally { busy = false; }
    };
    if (now) void run();
    if (everyMs === undefined) return () => controller.abort();
    const tick = () => { if (shown()) void run(); };
    const timer = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [everyMs, ...deps]);
}

export function whenShown(run: () => void, signal: AbortSignal) {
  if (shown()) return run();
  const wait = () => {
    if (!shown()) return;
    document.removeEventListener('visibilitychange', wait);
    if (!signal.aborted) run();
  };
  document.addEventListener('visibilitychange', wait);
  signal.addEventListener('abort', () => document.removeEventListener('visibilitychange', wait), { once: true });
}
