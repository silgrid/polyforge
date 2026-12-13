// goio.ts — the Go I/O and encoding/json behaviour the step-ledger readers
// share (polyforge#286 dev.29 D3a; internal to pf-engine's stepcall,
// pendingwrites and sessionjsonl, not exported from a module index):
// bufio.Scanner's line scan with its token bound, a per-key async mutex,
// json.Unmarshal into interface{} (numbers range-checked as Go does) and
// int64 arithmetic. Go strings, the *PathError text and a full write are
// pf-core gostd's.

import type { FileHandle } from 'node:fs/promises';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { GoJSONError } from '@polyforge/contract/host';
import { getSystemErrorMessage } from 'node:util';

export function recordError(action: string, path: string, cause: unknown): Error {
  const { code, errno, message } = cause as NodeJS.ErrnoException;
  const detail = code === 'EISDIR' ? 'is a directory' : code === 'EIO' ? 'input/output error'
    : errno && errno < 0 ? getSystemErrorMessage(errno) : message;
  return Object.assign(new Error(`${action} ${path}: ${detail}`, { cause }), { code });
}

// ---- Go strings -------------------------------------------------------------
//
// A Go string is bytes. The readers here take a file's bytes as B2's
// lossless Go string (pf-core gostd.decodeGoString: an invalid UTF-8
// byte b is the lone surrogate U+DC00+b) and write a string back with
// gostd.encodeGoString, so a json.RawMessage that carries invalid bytes is
// kept and written byte for byte as Go keeps it. A JSON string *decoded*
// from such text is what encoding/json makes of it: each invalid byte one
// U+FFFD (fixDecoded / normalizeDecoded).

const ESCAPED_BYTE = /(?<![\ud800-\udbff])[\udc80-\udcff]/g;

/** A string json.Unmarshal decoded from lossless Go text: each escaped invalid byte becomes U+FFFD, as Go's decoder writes it. */
export function fixDecoded(s: string): string {
  return s.replace(ESCAPED_BYTE, '�');
}

/**
 * fixDecoded over a decoded value: every string and every object key (a Go
 * map's keys are decoded strings too; a key that becomes another's keeps the
 * later value, as Go's map assignment does). A GoRawJSON keeps its text.
 */
export function normalizeDecoded<T>(v: T): T {
  if (typeof v === 'string') return fixDecoded(v) as T;
  if (Array.isArray(v)) return v.map(normalizeDecoded) as T;
  if (v === null || typeof v !== 'object' || v instanceof GoRawJSON) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const key = fixDecoded(k);
    const val = normalizeDecoded(x);
    if (key === '__proto__') Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
    else out[key] = val;
  }
  return out as T;
}

// ---- bufio.Scanner ----------------------------------------------------------

/** bufio.ErrTooLong's text. */
export const ErrTooLongText = 'bufio.Scanner: token too long';

/** bufio.ErrTooLong: a line reached the scanner's token bound. */
export class ScanTooLongError extends Error {
  constructor() {
    super(ErrTooLongText);
    this.name = 'ScanTooLongError';
  }
}

/**
 * Feeds every line of the open file to onLine, in order, as bufio.Scanner
 * with ScanLines and Buffer(make([]byte, 64<<10), maxToken) yields them: the
 * line's bytes without its newline and one trailing \r; a final line without
 * a newline is a line, a file ending in a newline has no empty last line. A
 * line of maxToken bytes or more (counted before the \r drop) stops the scan
 * with ScanTooLongError — the lines before it were fed (the scanner's buffer
 * grows to exactly maxToken and fails when it fills without a newline). A
 * read failure rejects with Go's *PathError text.
 */
export async function scanLines(fh: FileHandle, path: string, maxToken: number, onLine: (line: Buffer) => void): Promise<void> {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let parts: Buffer[] = [];
  let held = 0;
  for (;;) {
    let n: number;
    try {
      ({ bytesRead: n } = await fh.read(chunk, 0, chunk.length, null));
    } catch (e) {
      throw recordError('read', path, e);
    }
    if (n === 0) break;
    let data = chunk.subarray(0, n);
    for (;;) {
      const i = data.indexOf(0x0a);
      if (i < 0) {
        if (held + data.length >= maxToken) throw new ScanTooLongError();
        parts.push(Buffer.from(data));
        held += data.length;
        break;
      }
      if (held + i >= maxToken) throw new ScanTooLongError();
      const line = held > 0 ? Buffer.concat([...parts, data.subarray(0, i)]) : Buffer.from(data.subarray(0, i));
      parts = [];
      held = 0;
      onLine(dropCR(line));
      data = data.subarray(i + 1);
    }
  }
  if (held > 0) onLine(dropCR(Buffer.concat(parts)));
}

function dropCR(b: Buffer): Buffer {
  return b.length > 0 && b[b.length - 1] === 0x0d ? b.subarray(0, b.length - 1) : b;
}

// ---- a per-key mutex --------------------------------------------------------

/** sync.Map of *sync.Mutex, async: fn runs alone among the callers of the same key, in arrival order. */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

// ---- encoding/json ----------------------------------------------------------

/**
 * Throws as json.Unmarshal into an interface{} slot does on a number
 * strconv.ParseFloat refuses (out of float64's range): A0's decoder converts
 * an interface{} number with Number() and so takes ±Infinity silently.
 */
function checkFinite(v: unknown): void {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new GoJSONError('json: cannot unmarshal number into Go value of type float64');
  } else if (Array.isArray(v)) {
    for (const x of v) checkFinite(x);
  } else if (v !== null && typeof v === 'object') {
    for (const x of Object.values(v as Record<string, unknown>)) checkFinite(x);
  }
}

/** json.Unmarshal(text, &v) with v an interface{}: plain objects, float64 numbers; throws as Go errors. */
export function unmarshalAny(text: string): unknown {
  let v: unknown;
  try { v = JSON.parse(text); }
  catch (err) { throw new GoJSONError(`json: ${(err as Error).message}`); }
  checkFinite(v);
  return normalizeDecoded(v);
}

/** The same check on a decoded interface{} value (a struct's `any` field decoded by A0's decoder). */
export function checkAny(v: unknown): void {
  checkFinite(v);
}

/** json.Valid. */
export function jsonValid(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** A map[string]json.RawMessage's value under key (own keys only), as Go's index answers it. */
export function rawOf(m: Readonly<Record<string, GoRawJSON>> | null | undefined, key: string): GoRawJSON | undefined {
  return m && Object.hasOwn(m, key) ? m[key] : undefined;
}

// ---- int64 ------------------------------------------------------------------

/** int64 two's-complement wrap of an exact integer. */
export function int64(b: bigint): bigint {
  return BigInt.asIntN(64, b);
}

/** A Go integer as the TS value carries it: a number when it is safe, else the bigint. */
export function goInt(b: bigint): number | bigint {
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/** An int field's value as an exact integer (absent = 0). */
export function big(v: number | bigint | undefined | null): bigint {
  return v === undefined || v === null ? 0n : BigInt(v);
}

/** int64(f) of a float64, as amd64's CVTTSD2SI answers it (out of range or NaN: math.MinInt64). */
export function int64OfFloat(f: number): bigint {
  if (!Number.isFinite(f) || f >= 2 ** 63 || f < -(2 ** 63)) return -(2n ** 63n);
  return BigInt(Math.trunc(f));
}
