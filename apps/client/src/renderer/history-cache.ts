import type { History } from '../../../../packages/contract/src/index.ts';

// The page's memory of the sessions it showed, so that a return to one shows it at once while a read brings it up to
// date. Memory only, and a few sessions: a reload starts empty.
const limit = 8;
const kept = new Map<string, History>();

/** The history last shown under `key` (`<connection key>:<session id>`), if any. */
export function cachedHistory(key: string): History | undefined {
  const history = kept.get(key);
  if (history) {
    kept.delete(key);
    kept.set(key, history);
  }
  return history;
}

/** Keeps `history` as the one shown under `key`; the session shown longest ago goes past the limit. */
export function keepHistory(key: string, history: History): void {
  kept.delete(key);
  kept.set(key, history);
  for (const oldest of kept.keys()) {
    if (kept.size <= limit) break;
    kept.delete(oldest);
  }
}
