import { setTimeout as delay } from 'node:timers/promises';

/**
 * A non-positive ms waits for the next timer tick. Rejects with an AbortError as soon as signal aborts, an
 * already-aborted one at once.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(Math.max(0, ms), undefined, signal === undefined ? undefined : { signal });
}
