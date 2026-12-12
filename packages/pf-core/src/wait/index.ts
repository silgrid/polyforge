// @polyforge/pf-core wait — the one cancellable pause.

import { setTimeout as delay } from 'node:timers/promises';

/**
 * abortableSleep resolves after ms (a non-positive ms waits for the next timer tick) and rejects with an AbortError
 * as soon as signal aborts, an already-aborted signal at once; the timer and the abort listener end with it.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(Math.max(0, ms), undefined, signal === undefined ? undefined : { signal });
}
