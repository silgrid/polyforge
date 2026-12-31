export function keptReads(clock: () => number) {
  const kept = new Map<string, { done?: number; ttl: number; read: Promise<unknown> }>();
  return function shared<T>(key: unknown[], ttl: number, read: () => Promise<T>): Promise<T> {
    const at = clock();
    for (const [id, entry] of kept) if (entry.done !== undefined && at - entry.done >= entry.ttl) kept.delete(id);
    const id = JSON.stringify(key);
    const hit = kept.get(id);
    if (hit) return hit.read as Promise<T>;
    const entry: { done?: number; ttl: number; read: Promise<unknown> } = { ttl, read: Promise.resolve(undefined) };
    const forget = () => { if (kept.get(id) === entry) kept.delete(id); };
    entry.read = read().then(result => {
      const outcome = result as { failure?: unknown; issue?: unknown } | null | undefined;
      if (outcome?.failure || outcome?.issue) forget();
      else entry.done = clock();
      return result;
    }, error => { forget(); throw error; });
    kept.set(id, entry);
    return entry.read as Promise<T>;
  };
}
