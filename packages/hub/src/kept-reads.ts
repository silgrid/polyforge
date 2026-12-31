export type KeptReadResult = { failure?: unknown; issue?: unknown };

export function keptReads(clock: () => number = Date.now) {
  const kept = new Map<string, { done?: number; ttl: number; read: Promise<unknown> }>();
  return function shared<T>(key: unknown[], ttl: number, read: () => Promise<T>): Promise<T> {
    const at = clock();
    for (const [id, entry] of kept) {
      if (entry.done !== undefined && at - entry.done >= entry.ttl) kept.delete(id);
    }
    const id = JSON.stringify(key);
    const hit = kept.get(id);
    if (hit) return hit.read as Promise<T>;
    const entry: { done?: number; ttl: number; read: Promise<unknown> } = { ttl, read: Promise.resolve(undefined) };
    const forget = () => {
      if (kept.get(id) === entry) kept.delete(id);
    };
    entry.read = read().then(result => {
      const failed = result !== null && typeof result === 'object'
        && (('failure' in result && Boolean((result as KeptReadResult).failure))
          || ('issue' in result && Boolean((result as KeptReadResult).issue)));
      if (failed) forget();
      else entry.done = clock();
      return result;
    }, error => {
      forget();
      throw error;
    });
    kept.set(id, entry);
    return entry.read as Promise<T>;
  };
}
