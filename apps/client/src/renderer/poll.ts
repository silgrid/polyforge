// How the page polls (CU10, owner 12-04): reads repeat while the page is visible; a hidden page reads nothing and reads
// at once when it shows again.
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { DependencyList } from 'react';

const shown = () => document.visibilityState === 'visible';

/**
 * Calls `read` every `everyMs` while the page is visible, and at once when it shows again; never while its previous call
 * still runs. It is also called at once whenever `deps` change, unless `now` is false. `everyMs` undefined: no repeats,
 * only that first call. `read` gets a signal that aborts when `deps` change or the view goes: a late answer is dropped.
 */
export function usePoll(read: (signal: AbortSignal) => unknown, everyMs: number | undefined, deps: DependencyList, now = true) {
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const run = async () => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      try { await latest.current(controller.signal); } catch { /* `read` reports its own failure */ } finally { busy = false; }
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
  }, [everyMs, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * For a poll that schedules its own next read: runs `run` now while the page is visible, else once it shows again
 * (unless `signal` aborted meanwhile).
 */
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
