import type { History } from '@polyforge/contract';

// A return to a session shows it at once while a read brings it up to date. Memory only: a reload starts empty.
const limit = 8;
const kept = new Map<string, History>();

/** `key`: `<connection key>:<session id>`. */
export function cachedHistory(key: string): History | undefined {
  const history = kept.get(key);
  if (history) {
    kept.delete(key);
    kept.set(key, history);
  }
  return history;
}

/** The session shown longest ago goes past the limit. */
export function keepHistory(key: string, history: History): void {
  kept.delete(key);
  kept.set(key, history);
  for (const oldest of kept.keys()) {
    if (kept.size <= limit) break;
    kept.delete(oldest);
  }
}
