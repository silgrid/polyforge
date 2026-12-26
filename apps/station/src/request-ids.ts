import type { ServerResponse } from 'node:http';
import { json, onAnswer } from './http.ts';
import type { Data } from './http.ts';

/** The answers kept for repeated writes, newest first out of the budget: at most this many… */
export const maxKeptAnswers = 1000;
/** …and at most this many characters of their JSON together. */
export const maxKeptBytes = 2 * 1024 * 1024;
// A bigger answer is not kept: a repeat of its request runs again.
const maxAnswerBytes = 64 * 1024;

export type Answer = { status: number; value: Data | null };
type Kept = { answer: Answer; size: number };

/**
 * Writes by request ID (`Idempotency-Key`, README「Request IDs」): a page sends every write with an ID of its own and,
 * when the answer was lost (the connection dropped while the write ran), sends it again with the same ID. The first
 * request under a key runs; its answer is kept, and a repeat — also one that arrives while the first still runs — gets
 * that answer (`idempotent-replayed: true`) without running anything. An answer that says nothing ran (`accepted: false`
 * or `outcome: 'refused'`), one that set a cookie, or one written other than as JSON is not kept: the repeat runs. Kept
 * in memory only: a restarted service runs a repeat again.
 */
export function createRequestIds({ entries = maxKeptAnswers, bytes = maxKeptBytes } = {}) {
  const kept = new Map<string, Kept>();
  const running = new Map<string, Promise<void>>();
  let size = 0;

  function keep(key: string, answer: Answer) {
    const entry = { answer, size: JSON.stringify(answer.value).length };
    if (entry.size > maxAnswerBytes) return;
    kept.set(key, entry);
    size += entry.size;
    for (const [oldest, item] of kept) {
      if (kept.size <= entries && size <= bytes) break;
      kept.delete(oldest);
      size -= item.size;
    }
  }

  return {
    /**
     * Runs `run` once per `key` (undefined: no key, it just runs). `failure` is the answer a thrown error is given (the
     * server writes it), so a failed write is kept as well.
     */
    async run(key: string | undefined, res: ServerResponse, run: () => Promise<void>, failure: (error: unknown) => Answer): Promise<void> {
      if (key === undefined) return run();
      for (let first = running.get(key); first; first = running.get(key)) await first;
      const known = kept.get(key);
      if (known) {
        res.setHeader('idempotent-replayed', 'true');
        return json(res, known.answer.status, known.answer.value);
      }
      const done = Promise.withResolvers<void>();
      running.set(key, done.promise);
      let answer: Answer | undefined;
      onAnswer(res, (status, value) => { answer ??= { status, value }; });
      try { await run(); } catch (error) {
        answer ??= failure(error);
        throw error;
      } finally {
        running.delete(key);
        if (answer && answer.value?.accepted !== false && answer.value?.outcome !== 'refused' && res.getHeader('set-cookie') === undefined) {
          keep(key, answer);
        }
        done.resolve();
      }
    },
  };
}
