import { createContext, useContext, useEffect, useLayoutEffect, useRef, type DependencyList } from 'react';

export type TopicSource = (topic: string, refresh: () => void) => () => void;
export const TopicContext = createContext<TopicSource | null>(null);

export function useTopic(topic: string | undefined, read: (signal: AbortSignal) => unknown, deps: DependencyList = [], readFirst = true) {
  const subscribe = useContext(TopicContext);
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });
  useEffect(() => {
    if (!topic) return;
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    let pending = false;
    async function refresh() {
      pending = true;
      if (busy) return;
      busy = true;
      while (pending && !signal.aborted && document.visibilityState === 'visible') {
        pending = false;
        try { await latest.current(signal); } catch { /* The view reports read errors. */ }
      }
      busy = false;
    }
    const stop = subscribe?.(topic, refresh);
    document.addEventListener('visibilitychange', refresh);
    if (readFirst) void refresh();
    return () => {
      controller.abort();
      stop?.();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [subscribe, topic, ...deps]);
}
