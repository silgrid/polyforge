/** 测试 and 添加 a page may abandon (its dialog closed meanwhile), by the page's own attempt id; only the `owner` that
 * started one can. */
export function createAttempts<Owner>() {
  const running = new Map<string, { owner: Owner; abort: AbortController }>();
  return {
    async run<T>(owner: Owner, id: unknown, task: (signal?: AbortSignal) => Promise<T>): Promise<T> {
      const attempt = typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) && !running.has(id) ? id : undefined;
      if (!attempt) return task();
      const abort = new AbortController();
      running.set(attempt, { owner, abort });
      try { return await task(abort.signal); }
      finally { if (running.get(attempt)?.abort === abort) running.delete(attempt); }
    },
    abandon(owner: Owner, id: unknown) {
      const found = typeof id === 'string' ? running.get(id) : undefined;
      if (!found || found.owner !== owner) return;
      running.delete(id as string);
      found.abort.abort();
    },
  };
}
