import { resolve } from 'node:path';

const tails = new Map<string, Promise<void>>();

/**
 * Serialize writes to one host's custom workflows in this process. The key is
 * the normalized absolute directory, so every project, Cell and page share one queue.
 */
export function withLaneWrite<T>(custom: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(custom);
  const previous = tails.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tail = next.then(() => undefined, () => undefined);
  tails.set(key, tail);
  return next.finally(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
}
