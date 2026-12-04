// errors.ts — how yaml.v3 v3.0.1 reports failure, in TS (polyforge#286
// dev.29 B1). Ported from gopkg.in/yaml.v3 yaml.go (yamlError, fail, failf,
// handleErr, TypeError); Copyright (c) 2011-2019 Canonical Ltd, Apache-2.0.
//
// - YAMLError: an error yaml.v3 returns; .message is Go's err.Error() byte
//   for byte (as a JS string).
// - YAMLTypeError: *yaml.TypeError (decoding went on; .errors are the
//   collected "line N: ..." texts).
// - YAMLPanic: a Go runtime panic yaml.v3 does not recover (index out of
//   range, hash of an unhashable map key, an "internal error" panic):
//   .message is fmt.Sprint of the panic value. Distinct from YAMLError so a
//   caller can tell "Go would have crashed" from "Go returned an error".
//
// failf/fail throw a YAMLError where Go panics with yamlError{err}; the
// public entry points let it propagate, which is what handleErr turns into
// a returned error.

export class YAMLError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YAMLError';
  }
}

/** yaml.TypeError. */
export class YAMLTypeError extends YAMLError {
  readonly errors: string[];
  /** what decoding produced anyway (Go leaves it in the out value) */
  value: unknown = undefined;
  constructor(errors: string[]) {
    super('yaml: unmarshal errors:\n  ' + errors.join('\n  '));
    this.name = 'YAMLTypeError';
    this.errors = errors;
  }
}

/** A Go runtime panic inside yaml.v3 (not an error it returns). */
export class YAMLPanic extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YAMLPanic';
  }
}

/** failf: panic(yamlError{fmt.Errorf("yaml: "+format, args...)}). */
export function failf(message: string): never {
  throw new YAMLError('yaml: ' + message);
}

/** fail: panic(yamlError{err}). */
export function fail(err: YAMLError): never {
  throw err;
}

/** A Go runtime panic with the given value text. */
export function goPanic(message: string): never {
  throw new YAMLPanic(message);
}

/** runtime error: index out of range [i] with length n (Go drops the length for a negative index). */
export function indexPanic(i: number, n: number): never {
  if (i < 0) throw new YAMLPanic(`runtime error: index out of range [${i}]`);
  throw new YAMLPanic(`runtime error: index out of range [${i}] with length ${n}`);
}

/** s[i] on a Go slice, bounds-checked. */
export function idx<T>(s: readonly T[], i: number): T {
  if (i < 0 || i >= s.length) indexPanic(i, s.length);
  return s[i]!;
}
