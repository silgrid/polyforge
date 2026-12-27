// wait.ts — what the frames' bounded waits share: an abort's reason as Go's ctx.Err() text.

/** Why signal ended a wait, as Go words a context's end ("context deadline exceeded" / "context canceled"). */
export function abortText(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'TimeoutError') return 'context deadline exceeded';
  return 'context canceled';
}
