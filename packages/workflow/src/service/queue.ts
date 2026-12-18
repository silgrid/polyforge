import { resolve } from 'node:path';

const tails = new Map<string, Promise<void>>();

export function workspaceKey(workspace: string) {
  return resolve(workspace);
}

/**
 * Serialize workspace mutations in this process. The key is the normalized
 * absolute workspace path, so every project, Cell and page share one queue.
 */
export function withWorkspaceWrite<T>(workspace: string, task: () => Promise<T>): Promise<T> {
  const key = workspaceKey(workspace);
  const previous = tails.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tail = next.then(() => undefined, () => undefined);
  tails.set(key, tail);
  return next.finally(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
}
