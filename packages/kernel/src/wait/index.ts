import { setTimeout as delay } from 'node:timers/promises';

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(Math.max(0, ms), undefined, signal === undefined ? undefined : { signal });
}
