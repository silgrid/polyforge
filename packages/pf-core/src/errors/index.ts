// @polyforge/pf-core/errors — the TS pf's one typed refusal (polyforge#286 dev.29 K0 F1; Go:
// internal/common/api/errors.go api.Error with Error() and HTTPStatus(), errors.As over a %w chain).
//
// PfError carries api.Error's code, detail and extra; its message is Go's Error() ("CODE: detail", the bare detail
// when the code is empty), httpStatus the code's numeric suffix (400–599, else 500), toAPIError() the envelope a
// refusal travels in. ApiError (config) and AihubError (aihub) extend it under their own names. asPfError finds
// one down a chain of `cause` links — WrappedError's included. WrappedError/asError are the config layer's %w and
// errors.As, moved here unchanged (config still exports them).

import type * as api from '../contract/gen/api.ts';
import { GoRawJSON } from '../contract/gotype.ts';
import { httpStatusOf } from '../contract/envelope.ts';

/** A typed refusal: api.Error's code/detail/extra. */
export class PfError extends Error {
  readonly code: string;
  readonly detail: string;
  /** the envelope's extra, as written (json.RawMessage); undefined when absent */
  readonly extra: GoRawJSON | undefined;
  constructor(code: string, detail: string, extra?: GoRawJSON, options?: ErrorOptions) {
    super(code === '' ? detail : `${code}: ${detail}`, options);
    this.name = 'PfError';
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }

  /** api.Error.HTTPStatus: the code's numeric suffix when it is 400–599, else 500. */
  get httpStatus(): number {
    return httpStatusOf(this.code);
  }

  /** The api.Error envelope (detail and extra omitted when empty, as Go's omitempty does). */
  toAPIError(): api.Error {
    const e: api.Error = { code: this.code };
    if (this.detail !== '') e.detail = this.detail;
    if (this.extra !== undefined) e.extra = this.extra;
    return e;
  }
}

/** errors.As(err, *api.Error): the first PfError down err's `cause` chain (WrappedError links included); null when none. */
export function asPfError(err: unknown): PfError | null {
  const seen = new Set<unknown>();
  let e: unknown = err;
  while (typeof e === 'object' && e !== null && !seen.has(e)) {
    if (e instanceof PfError) return e;
    seen.add(e);
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

/** A wrapped error that keeps the typed cause reachable (Go's %w). */
export class WrappedError extends Error {
  readonly cause: unknown;
  constructor(prefix: string, cause: unknown) {
    super(prefix + (cause instanceof Error ? cause.message : String(cause)));
    this.name = 'WrappedError';
    this.cause = cause;
  }
}

/** An error's text: its message, or String(e) for a thrown non-Error (the one spelling of that conversion). */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** errors.As over WrappedError chains. */
export function asError<T extends Error>(err: unknown, cls: abstract new (...args: never[]) => T): T | null {
  let e: unknown = err;
  while (e !== undefined && e !== null) {
    if (e instanceof cls) return e;
    e = e instanceof WrappedError ? e.cause : undefined;
  }
  return null;
}
