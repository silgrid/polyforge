import type { History } from '@polyforge/contract';

const limit = 8;
const kept = new Map<string, History>();

export function cachedHistory(key: string): History | undefined {
  const history = kept.get(key);
  if (history) {
    kept.delete(key);
    kept.set(key, history);
  }
  return history;
}

export function keepHistory(key: string, history: History): void {
  kept.delete(key);
  kept.set(key, history);
  for (const oldest of kept.keys()) {
    if (kept.size <= limit) break;
    kept.delete(oldest);
  }
}
