// A refusal travels as code, detail and extra; its message is "CODE: detail", or the bare detail when the code is
// empty.

/** A JSON text to embed; JSON.stringify writes the value it holds. */
export class GoRawJSON {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  toJSON(): unknown {
    return JSON.parse(this.text);
  }
}

/** The code's numeric suffix when it is 400–599, else 500. */
export function httpStatusOf(code: string): number {
  if (code.length < 4 || code[code.length - 4] !== '-') return 500;
  const digits = code.slice(-3);
  if (!/^[0-9]{3}$/.test(digits)) return 500;
  const n = Number(digits);
  return n < 400 || n > 599 ? 500 : n;
}

export class PfError extends Error {
  readonly code: string;
  readonly detail: string;
  /** as written; undefined when absent */
  readonly extra: GoRawJSON | undefined;
  constructor(code: string, detail: string, extra?: GoRawJSON, options?: ErrorOptions) {
    super(code === '' ? detail : `${code}: ${detail}`, options);
    this.name = 'PfError';
    this.code = code;
    this.detail = detail;
    this.extra = extra;
  }

  get httpStatus(): number {
    return httpStatusOf(this.code);
  }

  /** Detail and extra are omitted when empty. */
  toAPIError() {
    const e: { code: string; detail?: string; extra?: GoRawJSON } = { code: this.code };
    if (this.detail !== '') e.detail = this.detail;
    if (this.extra !== undefined) e.extra = this.extra;
    return e;
  }
}

/** The first PfError down err's `cause` chain; null when none. */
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

export function failure(status: number, detail: string, extra?: Record<string, unknown>): PfError {
  return new PfError(`HTTP-${status}`, detail, extra && new GoRawJSON(JSON.stringify(extra)));
}

/** 2 for a typed refusal whose code is 5xx, else 1. */
export function exitCode(err: unknown): number {
  const ae = asPfError(err);
  return ae !== null && ae.httpStatus >= 500 ? 2 : 1;
}

/** Keeps the typed cause reachable. */
export class WrappedError extends Error {
  readonly cause: unknown;
  constructor(prefix: string, cause: unknown) {
    super(prefix + errorText(cause));
    this.name = 'WrappedError';
    this.cause = cause;
  }
}

/** The one spelling of this conversion. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Follows WrappedError links only, never a plain `cause`. */
export function asError<T extends Error>(err: unknown, cls: abstract new (...args: never[]) => T): T | null {
  let e: unknown = err;
  while (e !== undefined && e !== null) {
    if (e instanceof cls) return e;
    e = e instanceof WrappedError ? e.cause : undefined;
  }
  return null;
}
