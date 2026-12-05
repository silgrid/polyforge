// internal.ts — small Go-runtime equivalents the interaction files share (polyforge#286 dev.29 D2d). Not part of
// the module's face: index.ts does not export this file.

import { WrappedError } from '@polyforge/pf-core/errors';

/** Go's `%v` of an error value: its Error() text, `<nil>` for none. */
export function errText(err: unknown): string {
  if (err === null || err === undefined) return '<nil>';
  return err instanceof Error ? err.message : String(err);
}

/** Go's time.Duration.String() of a whole number of milliseconds ("0s", "1.5s", "31m0s", "1h0m5s", "250ms"). */
export function goDurationString(ms: number): string {
  const total = Math.trunc(ms);
  if (total === 0) return '0s';
  const neg = total < 0;
  let v = Math.abs(total);
  let out: string;
  if (v < 1000) {
    out = `${v}ms`;
  } else {
    const frac = v % 1000;
    v = Math.floor(v / 1000);
    let s = String(v % 60);
    if (frac !== 0) s += '.' + String(frac).padStart(3, '0').replace(/0+$/, '');
    out = s + 's';
    v = Math.floor(v / 60);
    if (v > 0) {
      out = String(v % 60) + 'm' + out;
      v = Math.floor(v / 60);
      if (v > 0) out = String(v) + 'h' + out;
    }
  }
  return neg ? '-' + out : out;
}

/**
 * Go's `time.Sleep`-in-a-select: resolves true after ms, or false as soon as signal aborts (an already-aborted
 * signal resolves false at once). The timer never outlives the wait.
 */
export function sleepFor(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
