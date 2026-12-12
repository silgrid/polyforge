// internal.ts — small Go-runtime equivalents the interaction files share (polyforge#286 dev.29 D2d). Not part of
// the module's face: index.ts does not export this file.

import { WrappedError, errorText } from '@polyforge/pf-core/errors';

/** Go's `%v` of an error value: its Error() text, `<nil>` for none. */
export function errText(err: unknown): string {
  if (err === null || err === undefined) return '<nil>';
  return errorText(err);
}

/** Go's errors.Is against a sentinel: target on err's `cause` chain (err included), by identity; cycles end. */
export function hasCause(err: unknown, target: Error): boolean {
  const seen = new Set<unknown>();
  let e: unknown = err;
  while (e !== null && e !== undefined && !seen.has(e)) {
    if (e === target) return true;
    seen.add(e);
    e = e instanceof Error ? e.cause : undefined;
  }
  return false;
}


/**
 * Go's fmt.Errorf with %w inside the text: a WrappedError (K0's %w, so errors.As/asError and every isX helper reach
 * the cause) whose message is exactly text.
 */
export function wrapText(text: string, cause: unknown): WrappedError {
  const e = new WrappedError('', cause);
  e.message = text;
  return e;
}
