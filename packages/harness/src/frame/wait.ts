// wait.ts — what the frames' bounded waits share (polyforge#286 dev.29 HX2): an abort's reason as Go's ctx.Err()
// text, and the JSON object view of a record field.

import type { Frame } from '../parse/index.ts';

/** Why signal ended a wait, as Go words a context's end ("context deadline exceeded" / "context canceled"). */
export function abortText(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'TimeoutError') return 'context deadline exceeded';
  return 'context canceled';
}

/** value when it is a JSON object, else {} (V `record`). */
export function object(value: unknown): Frame {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : {};
}
