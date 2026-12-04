// gojson.ts — JSON byte-for-byte as Go's encoding/json (v1) writes it
// (polyforge#286 dev.29 A0, plan-arch §4.1: `<>&` escaped, nil is null,
// omitempty, struct field order). The output is a JS string whose UTF-8
// bytes are Go's bytes.
//
// - marshal = json.Marshal, marshalIndent = json.MarshalIndent,
//   encodeLine = json.Encoder.Encode (trailing newline; escapeHTML false is
//   Encoder.SetEscapeHTML(false)), indent = json.Indent, compact = the
//   compaction a json.RawMessage gets inside Marshal.
// - Typed values follow their descriptor (gotype.ts): fields in descriptor
//   order, undefined = the Go zero value, omitempty/omitzero as Go decides
//   them per kind, time.Time as RFC 3339 with nanoseconds, []byte base64.
// - An untyped value (go.any, or a JS value inside one) encodes as Go's
//   interface{} holding the decoded shape: number → float64, a plain object
//   or a Map → map (keys sorted by code point, as Go sorts the UTF-8 bytes);
//   an OrderedObject keeps its entries' order, a GoTyped uses its type, a
//   GoRawJSON is compacted, a Date is a time.Time, a Uint8Array is []byte.
// - Strings: `"` `\` and controls escaped (\b \f \n \r \t short, others
//   \u00XX), `<` `>` `&` as \u003c \u003e \u0026 unless escapeHTML is
//   false, U+2028/U+2029 always escaped, DEL left alone. A Uint8Array in a
//   string slot is a Go string's raw bytes: each invalid UTF-8 byte is
//   \ufffd, as Go writes it. A lone UTF-16 surrogate (no Go string has one)
//   is written \ufffd as well.
// - decode = json.Unmarshal into a typed value (the subset the contract
//   needs): unknown fields dropped; exact, then case-folded field match
//   (Go's fold); null leaves a non-nilable field as it was and makes a
//   nilable one nil, a null map element is the element's zero; a duplicate
//   key decodes into the value already there (struct, pointer target and
//   slice elements merge, a map keeps its other entries); integers must be
//   integer literals in int64/uint64 range, floats finite in their width;
//   `,string` takes exactly one quoted literal; times are range-checked;
//   []byte is decoded from base64; interface{} gets plain objects and
//   float64 numbers; a RawMessage keeps its text. Integer widths below 64
//   bits are not range-checked (the descriptors do not carry them).

import { GoRawJSON, GoTyped, OrderedObject, type GoField, type GoType } from './gotype.ts';

export interface GoEncodeOptions {
  /** escape `<` `>` `&` (default true, as json.Marshal) */
  escapeHTML?: boolean;
}

export class GoJSONError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoJSONError';
  }
}

/** The zero time.Time, as encoding/json writes it. */
export const GO_ZERO_TIME = '0001-01-01T00:00:00Z';

const HEX = '0123456789abcdef';

function escapeASCII(c: number): string {
  switch (c) {
    case 0x22: return '\\"';
    case 0x5c: return '\\\\';
    case 0x08: return '\\b';
    case 0x0c: return '\\f';
    case 0x0a: return '\\n';
    case 0x0d: return '\\r';
    case 0x09: return '\\t';
  }
  return '\\u00' + HEX[c >> 4] + HEX[c & 15];
}

function asciiNeedsEscape(c: number, escapeHTML: boolean): boolean {
  return c < 0x20 || c === 0x22 || c === 0x5c || (escapeHTML && (c === 0x3c || c === 0x3e || c === 0x26));
}

/** A JSON string literal, as Go writes a string (or a Go string's raw bytes). */
export function quote(s: string | Uint8Array, escapeHTML = true): string {
  if (typeof s !== 'string') return quoteBytes(s, escapeHTML);
  let out = '"';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let esc: string;
    if (c < 0x80) {
      if (!asciiNeedsEscape(c, escapeHTML)) continue;
      esc = escapeASCII(c);
    } else if (c === 0x2028 || c === 0x2029) {
      esc = c === 0x2028 ? '\\u2028' : '\\u2029';
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        i++;
        continue;
      }
      esc = '\\ufffd';
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      esc = '\\ufffd';
    } else {
      continue;
    }
    out += s.slice(start, i) + esc;
    start = i + 1;
  }
  return out + s.slice(start) + '"';
}

/** Go's utf8.DecodeRune: [rune, size]; an invalid sequence is [0xFFFD, 1]. */
function decodeRune(b: Uint8Array, i: number): [number, number] {
  const b0 = b[i]!;
  if (b0 < 0x80) return [b0, 1];
  const cont = (j: number, lo = 0x80, hi = 0xbf) => i + j < b.length && b[i + j]! >= lo && b[i + j]! <= hi;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    return cont(1) ? [((b0 & 0x1f) << 6) | (b[i + 1]! & 0x3f), 2] : [0xfffd, 1];
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    const lo = b0 === 0xe0 ? 0xa0 : 0x80;
    const hi = b0 === 0xed ? 0x9f : 0xbf;
    if (cont(1, lo, hi) && cont(2)) {
      return [((b0 & 0x0f) << 12) | ((b[i + 1]! & 0x3f) << 6) | (b[i + 2]! & 0x3f), 3];
    }
    return [0xfffd, 1];
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    const lo = b0 === 0xf0 ? 0x90 : 0x80;
    const hi = b0 === 0xf4 ? 0x8f : 0xbf;
    if (cont(1, lo, hi) && cont(2) && cont(3)) {
      return [((b0 & 0x07) << 18) | ((b[i + 1]! & 0x3f) << 12) | ((b[i + 2]! & 0x3f) << 6) | (b[i + 3]! & 0x3f), 4];
    }
  }
  return [0xfffd, 1];
}

function quoteBytes(b: Uint8Array, escapeHTML: boolean): string {
  let out = '"';
  for (let i = 0; i < b.length; ) {
    const [r, size] = decodeRune(b, i);
    if (r < 0x80) {
      out += asciiNeedsEscape(r, escapeHTML) ? escapeASCII(r) : String.fromCharCode(r);
    } else if (r === 0xfffd && size === 1) {
      out += '\\ufffd';
    } else if (r === 0x2028 || r === 0x2029) {
      out += r === 0x2028 ? '\\u2028' : '\\u2029';
    } else {
      out += String.fromCodePoint(r);
    }
    i += size;
  }
  return out + '"';
}

/** A float as encoding/json writes it (ES6 number formatting, Go's cutoffs). */
export function formatFloat(n: number, bits: 32 | 64 = 64): string {
  if (bits === 32) n = Math.fround(n);
  if (!Number.isFinite(n)) throw new GoJSONError(`json: unsupported value: ${n}`);
  if (n === 0) return Object.is(n, -0) ? '-0' : '0';
  // float64: JS's Number→String is the shortest round-trip form (ties to
  // even), with the same cutoffs (exponent below 1e-6 and from 1e21) and
  // exponent spelling
  if (bits === 64) return String(n);
  const [digits, exp] = shortestFloat32(Math.abs(n));
  const neg = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < Math.fround(1e-6) || abs >= Math.fround(1e21)) {
    const rest = digits.slice(1);
    return `${neg}${digits[0]}${rest ? '.' + rest : ''}e${exp < 0 ? '-' : '+'}${Math.abs(exp)}`;
  }
  if (exp >= 0) {
    const int = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
    const frac = digits.slice(exp + 1);
    return neg + int + (frac ? '.' + frac : '');
  }
  return `${neg}0.${'0'.repeat(-exp - 1)}${digits}`;
}

const pow = (b: bigint, e: number) => b ** BigInt(e);

/** a·10^j against b·2^k, exactly: negative, zero or positive. */
function cmpDecBin(a: bigint, j: number, b: bigint, k: number): number {
  const l = a * (j > 0 ? pow(10n, j) : 1n) * (k < 0 ? pow(2n, -k) : 1n);
  const r = b * (k > 0 ? pow(2n, k) : 1n) * (j < 0 ? pow(10n, -j) : 1n);
  return l < r ? -1 : l > r ? 1 : 0;
}

/**
 * The shortest decimal (digits, decimal exponent of the first digit) inside
 * a positive float32's rounding interval — strconv's shortest formatting
 * (Go 1.26: Dragonbox, internal/strconv/ftoadbox.go dboxFtoa32): the fewest
 * digits, the closest of those; a tie goes to the even last digit, except
 * at a power of two (mantissa 2^23, Algorithm 5.6), where it rounds up —
 * but to even at binary exponent -77. Exact (BigInt); the interval is
 * closed or open as round-half-even says.
 */
function shortestFloat32(x: number): [string, number] {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, x);
  const bitsU = dv.getUint32(0);
  const e = (bitsU >>> 23) & 0xff;
  const frac = bitsU & 0x7fffff;
  const m = e === 0 ? frac : frac | 0x800000;
  const k = (e === 0 ? 1 : e) - 150; // x = m·2^k
  // the interval, in units of 2^(k-2): (4m - low, 4m + 2), closed when m is even
  const low = m === 0x800000 && e > 1 ? 1 : 2;
  const lo = BigInt(4 * m - low);
  const hi = BigInt(4 * m + 2);
  const mid = BigInt(4 * m);
  const closed = m % 2 === 0;
  const tieUp = low === 1 && k !== -77;
  for (let p = 1; p <= 9; p++) {
    const s = x.toExponential(p - 1);
    const ei = s.indexOf('e');
    const d0 = BigInt(s.slice(0, ei).replace('.', ''));
    const j = Number(s.slice(ei + 1)) - (p - 1); // candidate = D·10^j
    let best: { d: bigint; dist: bigint } | undefined;
    for (let delta = -2n; delta <= 2n; delta++) {
      const d = d0 + delta;
      if (d <= 0n) continue;
      const cl = cmpDecBin(d, j, lo, k - 2);
      const ch = cmpDecBin(d, j, hi, k - 2);
      if (!(closed ? cl >= 0 && ch <= 0 : cl > 0 && ch < 0)) continue;
      // |D·10^j - x| scaled to integers
      const a = d * (j > 0 ? pow(10n, j) : 1n) * (k - 2 < 0 ? pow(2n, 2 - k) : 1n);
      const b = mid * (k - 2 > 0 ? pow(2n, k - 2) : 1n) * (j < 0 ? pow(10n, -j) : 1n);
      const dist = a > b ? a - b : b - a;
      if (!best || dist < best.dist || (dist === best.dist && (tieUp ? d > best.d : d % 2n === 0n))) best = { d, dist };
    }
    if (best) {
      let digits = best.d.toString();
      const exp = j + digits.length - 1;
      digits = digits.replace(/0+$/, '') || '0';
      return [digits, exp];
    }
  }
  throw new GoJSONError(`json: no shortest form for float32 ${x}`);
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A time.Time as encoding/json writes it (time.RFC3339Nano: fraction
 * without trailing zeros, Z for a zero offset). A string is read as
 * RFC 3339 and normalized; a Date is UTC with millisecond precision.
 */
export function formatTime(v: string | Date): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new GoJSONError('json: invalid Date');
    const y = v.getUTCFullYear();
    if (y < 0 || y > 9999) throw new GoJSONError(`json: Time.MarshalJSON: year outside of range [0,9999]: ${y}`);
    v = v.toISOString();
  }
  const m = RFC3339.exec(v);
  if (!m) throw new GoJSONError(`json: not an RFC 3339 time: ${JSON.stringify(v)}`);
  // time.Parse's ranges, and MarshalJSON's zone hour bound
  const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i]));
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo! - 1];
  if (days === undefined || d! < 1 || d! > days || h! > 23 || mi! > 59 || sec! > 59) {
    throw new GoJSONError(`json: time out of range: ${JSON.stringify(v)}`);
  }
  if (m[8] !== 'Z' && (Number(m[8]!.slice(1, 3)) > 23 || Number(m[8]!.slice(4, 6)) > 59)) {
    throw new GoJSONError(`json: Time.MarshalJSON: timezone hour outside of range [0,23]: ${JSON.stringify(v)}`);
  }
  const frac = (m[7] ?? '').slice(0, 9).replace(/0+$/, '');
  const zone = m[8] === '+00:00' || m[8] === '-00:00' ? 'Z' : m[8]!;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${frac ? '.' + frac : ''}${zone}`;
}

/** time.Time.IsZero: the instant is January 1, year 1, 00:00:00 UTC. */
function isZeroTime(v: unknown): boolean {
  if (v === undefined) return true;
  if (v instanceof Date) return v.getTime() === zeroDateMs();
  const m = RFC3339.exec(formatTime(v as string));
  if (!m) return false;
  if (m[7] && /[1-9]/.test(m[7])) return false;
  let offset = 0;
  if (m[8] !== 'Z') offset = (m[8]![0] === '-' ? -1 : 1) * (Number(m[8]!.slice(1, 3)) * 60 + Number(m[8]!.slice(4, 6)));
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setUTCHours(Number(m[4]), Number(m[5]) - offset, Number(m[6]), 0);
  return d.getTime() === zeroDateMs();
}

/**
 * reflect.Value.IsZero of a time.Time (a time inside a struct or array under
 * omitzero: no IsZero method is called there): the zero instant in UTC
 * (location nil), so an offset — even +00:00 — is not zero.
 */
function isReflectZeroTime(v: unknown): boolean {
  if (v === undefined) return true;
  if (v instanceof Date) return v.getTime() === zeroDateMs();
  if (typeof v !== 'string') return false;
  const m = RFC3339.exec(v);
  return !!m && m[8] === 'Z' && !(m[7] && /[1-9]/.test(m[7])) && `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` === '0001-01-01T00:00:00';
}

function zeroDateMs(): number {
  const d = new Date(0);
  d.setUTCFullYear(1, 0, 1);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** base64.StdEncoding (padded), as encoding/json writes []byte. */
export function base64(b: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < b.length; i += 3) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!;
  }
  if (i < b.length) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8);
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + (i + 1 < b.length ? B64[(n >> 6) & 63]! : '=') + '=';
  }
  return out;
}

/** Go's map key order: the keys' UTF-8 bytes, i.e. code points. */
export function compareKeys(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      const xs = x >= 0xd800 && x <= 0xdfff;
      const ys = y >= 0xd800 && y <= 0xdfff;
      if (xs !== ys) return xs ? 1 : -1; // a supplementary code point sorts after every BMP one
      return x - y;
    }
  }
  return a.length - b.length;
}

function typeErr(t: GoType, v: unknown): GoJSONError {
  const what = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  return new GoJSONError(`json: cannot encode a JS ${what} as Go ${t.kind}${t.name ? ' ' + t.name : ''}`);
}

function integer(t: GoType, v: unknown): string {
  if (v === undefined) return '0';
  if (typeof v === 'bigint') {
    if (t.kind === 'uint' && v < 0n) throw typeErr(t, v);
    return v.toString();
  }
  if (typeof v === 'number' && Number.isInteger(v)) {
    if (t.kind === 'uint' && v < 0) throw typeErr(t, v);
    return Object.is(v, -0) ? '0' : BigInt(v).toString();
  }
  throw typeErr(t, v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function mapEntries(v: unknown, t: GoType): [string, unknown][] {
  let entries: [string, unknown][];
  if (v instanceof Map) entries = [...v].map(([k, x]) => [String(k), x]);
  else if (isPlainObject(v)) entries = Object.keys(v).map((k) => [k, v[k]]);
  else throw typeErr(t, v);
  return entries.filter((e) => e[1] !== undefined).sort((a, b) => compareKeys(a[0], b[0]));
}

function encMap(t: GoType, v: unknown, h: boolean, elem: (x: unknown) => string): string {
  const parts = mapEntries(v, t).map(([k, x]) => quote(k, h) + ':' + elem(x));
  return '{' + parts.join(',') + '}';
}

function encDyn(v: unknown, h: boolean): string {
  if (v === undefined || v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      return formatFloat(v, 64);
    case 'bigint':
      return v.toString();
    case 'string':
      return quote(v, h);
  }
  if (Array.isArray(v)) return '[' + v.map((x) => encDyn(x, h)).join(',') + ']';
  if (v instanceof GoRawJSON) return compact(v.text, h);
  if (v instanceof GoTyped) return enc(v.type, v.value, h);
  if (v instanceof OrderedObject) {
    const parts = v.entries.filter((e) => e[1] !== undefined).map(([k, x]) => quote(k, h) + ':' + encDyn(x, h));
    return '{' + parts.join(',') + '}';
  }
  if (v instanceof Date) return quote(formatTime(v), h);
  if (v instanceof Uint8Array) return '"' + base64(v) + '"';
  if (v instanceof Map || isPlainObject(v)) return encMap(go_any, v, h, (x) => encDyn(x, h));
  throw typeErr(go_any, v);
}

const go_any: GoType = { kind: 'any' };

/** Go's isEmptyValue (omitempty). */
function isEmpty(t: GoType, v: unknown): boolean {
  switch (t.kind) {
    case 'string':
      return v === undefined || v === '' || (v instanceof Uint8Array && v.length === 0);
    case 'bool':
      return v === undefined || v === false;
    case 'int':
    case 'uint':
    case 'duration':
      return v === undefined || v === 0 || v === 0n;
    case 'float':
      return v === undefined || v === 0; // -0 too: reflect's IsZero is Float() == 0
    case 'ptr':
    case 'any':
      return v === undefined || v === null;
    case 'raw':
      return v === undefined || (v instanceof GoRawJSON && v.text.length === 0);
    case 'slice':
    case 'bytes':
      return v === undefined || v === null || (v as { length: number }).length === 0;
    case 'map':
      return v === undefined || v === null || (v instanceof Map ? v.size === 0 : Object.keys(v as object).length === 0);
    case 'array':
      return t.len === 0;
    case 'struct':
    case 'time':
      return false;
  }
}

/**
 * omitzero: the field type's IsZero method (time.Time: the zero instant),
 * else reflect.Value.IsZero — which, inside a struct or an array, compares
 * fields and elements and calls no method (method = false there).
 */
function isZero(t: GoType, v: unknown, method = true): boolean {
  switch (t.kind) {
    case 'string':
    case 'bool':
    case 'int':
    case 'uint':
    case 'duration':
    case 'float':
      return isEmpty(t, v);
    case 'ptr':
    case 'any':
    case 'slice':
    case 'bytes':
    case 'map':
      return v === undefined || v === null;
    case 'raw':
      return v === undefined;
    case 'time':
      return method ? isZeroTime(v) : isReflectZeroTime(v);
    case 'array':
      return v === undefined || (v as unknown[]).every((x) => isZero(t.elem!, x, false));
    case 'struct':
      return v === undefined || t.fields!().every((f) => isZero(f.type, (v as Record<string, unknown>)[f.name], false));
  }
}

/**
 * Whether `,string` applies: Go quotes a bool, integer (time.Duration
 * included), float or string field, or one unnamed pointer to one.
 */
function quotable(t: GoType): boolean {
  const k = t.kind === 'ptr' ? t.elem! : t;
  return ['bool', 'int', 'uint', 'float', 'duration', 'string'].includes(k.kind);
}

/** The `,string` option: a scalar's encoding written as a JSON string. */
function quoted(t: GoType, s: string): string {
  const k = t.kind === 'ptr' ? t.elem! : t;
  if (s === 'null') return s;
  if (k.kind === 'string') return quote(s, false);
  return '"' + s + '"';
}

function encStruct(t: GoType, v: unknown, h: boolean): string {
  if (v === undefined) v = {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw typeErr(t, v);
  const obj = v as Record<string, unknown>;
  let out = '{';
  let first = true;
  for (const f of t.fields!() as readonly GoField[]) {
    const fv = obj[f.name];
    if (f.omitempty && isEmpty(f.type, fv)) continue;
    if (f.omitzero && isZero(f.type, fv)) continue;
    let s = enc(f.type, fv, h);
    if (f.string && quotable(f.type)) s = quoted(f.type, s);
    out += (first ? '' : ',') + quote(f.name, h) + ':' + s;
    first = false;
  }
  return out + '}';
}

function enc(t: GoType, v: unknown, h: boolean): string {
  switch (t.kind) {
    case 'string':
      if (v === undefined) return '""';
      if (typeof v === 'string' || v instanceof Uint8Array) return quote(v, h);
      throw typeErr(t, v);
    case 'bool':
      if (v === undefined) return 'false';
      if (typeof v === 'boolean') return v ? 'true' : 'false';
      throw typeErr(t, v);
    case 'int':
    case 'uint':
    case 'duration':
      return integer(t, v);
    case 'float':
      if (v === undefined) return '0';
      if (typeof v === 'number') return formatFloat(v, t.bits ?? 64);
      if (typeof v === 'bigint') return formatFloat(Number(v), t.bits ?? 64);
      throw typeErr(t, v);
    case 'time':
      if (v === undefined) return '"' + GO_ZERO_TIME + '"';
      if (typeof v === 'string' || v instanceof Date) return quote(formatTime(v), h);
      throw typeErr(t, v);
    case 'bytes':
      if (v === undefined || v === null) return 'null';
      if (v instanceof Uint8Array) return '"' + base64(v) + '"';
      if (typeof v === 'string') return quote(v, h);
      throw typeErr(t, v);
    case 'ptr':
      return v === undefined || v === null ? 'null' : enc(t.elem!, v, h);
    case 'slice':
      if (v === undefined || v === null) return 'null';
      if (!Array.isArray(v)) throw typeErr(t, v);
      return '[' + v.map((x) => enc(t.elem!, x, h)).join(',') + ']';
    case 'array': {
      const a = v === undefined ? new Array(t.len).fill(undefined) : v;
      if (!Array.isArray(a) || a.length !== t.len) throw typeErr(t, v);
      return '[' + a.map((x) => enc(t.elem!, x, h)).join(',') + ']';
    }
    case 'map':
      if (v === undefined || v === null) return 'null';
      return encMap(t, v, h, (x) => enc(t.elem!, x, h));
    case 'any':
      return encDyn(v, h);
    case 'raw':
      if (v === undefined) return 'null';
      return encDyn(v, h);
    case 'struct':
      return encStruct(t, v, h);
  }
}

/** json.Marshal. */
export function marshal<T>(t: GoType<T>, v: T, opts: GoEncodeOptions = {}): string {
  return enc(t, v, opts.escapeHTML ?? true);
}

/** json.MarshalIndent. */
export function marshalIndent<T>(t: GoType<T>, v: T, prefix: string, ind: string, opts: GoEncodeOptions = {}): string {
  return indent(marshal(t, v, opts), prefix, ind);
}

/** json.Encoder.Encode (with SetEscapeHTML and SetIndent): one value and a newline. */
export function encodeLine<T>(t: GoType<T>, v: T, opts: GoEncodeOptions & { prefix?: string; indent?: string } = {}): string {
  const s = marshal(t, v, opts);
  return (opts.prefix || opts.indent ? indent(s, opts.prefix ?? '', opts.indent ?? '') : s) + '\n';
}

/**
 * json.Indent: leading space dropped, trailing space kept, `{}` and `[]`
 * stay empty, `": "` after a key, string contents untouched.
 */
export function indent(src: string, prefix: string, ind: string): string {
  new Parser(src).top(); // invalid JSON is an error, as in Go (not a silent re-spacing)
  const trail = /[ \t\r\n]*$/.exec(src)![0];
  const body = src.slice(0, src.length - trail.length);
  let out = '';
  let needIndent = false;
  let depth = 0;
  let inStr = false;
  let esc = false;
  const nl = (d: number) => '\n' + prefix + ind.repeat(d);
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') {
        inStr = false;
        out += body.slice(start, i + 1);
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue;
    if (needIndent && c !== '}' && c !== ']') {
      needIndent = false;
      depth++;
      out += nl(depth);
    }
    switch (c) {
      case '"':
        inStr = true;
        start = i;
        break;
      case '{':
      case '[':
        needIndent = true;
        out += c;
        break;
      case ',':
        out += c + nl(depth);
        break;
      case ':':
        out += ': ';
        break;
      case '}':
      case ']':
        if (needIndent) needIndent = false;
        else {
          depth--;
          out += nl(depth);
        }
        out += c;
        break;
      default:
        out += c;
    }
  }
  if (inStr) throw new GoJSONError('json: unexpected end of JSON input');
  return out + trail;
}

/**
 * The compaction encoding/json gives a json.RawMessage (and a Marshaler's
 * output): space outside strings dropped; with escapeHTML, `<` `>` `&` and
 * U+2028/U+2029 escaped; every other byte, existing escapes included, kept.
 */
export function compact(src: string, escapeHTML = true): string {
  new Parser(src).top(); // a syntax error is an error, as in Go
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (!inStr && (c === ' ' || c === '\t' || c === '\n' || c === '\r')) continue;
    if (escapeHTML) {
      if (c === '<') { out += '\\u003c'; continue; }
      if (c === '>') { out += '\\u003e'; continue; }
      if (c === '&') { out += '\\u0026'; continue; }
      if (c === '\u2028') { out += '\\u2028'; continue; }
      if (c === '\u2029') { out += '\\u2029'; continue; }
    }
    out += c;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
  }
  return out;
}

// ---- parsing ---------------------------------------------------------------

type Span = [number, number];

/** A JSON parser keeping object key order and each member's source span. */
class Parser {
  private readonly s: string;
  private i = 0;
  readonly spans = new WeakMap<object, Span[]>();
  constructor(s: string) {
    this.s = s;
  }
  private fail(what: string): never {
    throw new GoJSONError(`json: ${what} at offset ${this.i}`);
  }
  private ws(): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s.charCodeAt(this.i);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
      this.i++;
    }
  }
  top(): { value: unknown; span: Span } {
    this.ws();
    const start = this.i;
    const value = this.value();
    const span: Span = [start, this.i];
    this.ws();
    if (this.i !== this.s.length) this.fail('invalid character after top-level value');
    return { value, span };
  }
  private value(): unknown {
    const c = this.s[this.i];
    switch (c) {
      case '{':
        return this.object();
      case '[':
        return this.array();
      case '"':
        return this.string();
      case 't':
        return this.literal('true', true);
      case 'f':
        return this.literal('false', false);
      case 'n':
        return this.literal('null', null);
    }
    return this.number();
  }
  private literal<T>(word: string, v: T): T {
    if (!this.s.startsWith(word, this.i)) this.fail('invalid literal');
    this.i += word.length;
    return v;
  }
  private object(): OrderedObject {
    const entries: [string, unknown][] = [];
    const spans: Span[] = [];
    this.i++;
    this.ws();
    if (this.s[this.i] === '}') {
      this.i++;
    } else {
      for (;;) {
        this.ws();
        if (this.s[this.i] !== '"') this.fail('object key expected');
        const k = this.string();
        this.ws();
        if (this.s[this.i] !== ':') this.fail("':' expected");
        this.i++;
        this.ws();
        const start = this.i;
        entries.push([k, this.value()]);
        spans.push([start, this.i]);
        this.ws();
        if (this.s[this.i] === ',') {
          this.i++;
          continue;
        }
        if (this.s[this.i] === '}') {
          this.i++;
          break;
        }
        this.fail("',' or '}' expected");
      }
    }
    const o = new OrderedObject(entries);
    this.spans.set(o, spans);
    return o;
  }
  private array(): unknown[] {
    const out: unknown[] = [];
    const spans: Span[] = [];
    this.i++;
    this.ws();
    if (this.s[this.i] === ']') {
      this.i++;
    } else {
      for (;;) {
        this.ws();
        const start = this.i;
        out.push(this.value());
        spans.push([start, this.i]);
        this.ws();
        if (this.s[this.i] === ',') {
          this.i++;
          continue;
        }
        if (this.s[this.i] === ']') {
          this.i++;
          break;
        }
        this.fail("',' or ']' expected");
      }
    }
    this.spans.set(out, spans);
    return out;
  }
  private hex4(at: number): number {
    const h = this.s.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) this.fail('invalid \\u escape');
    return parseInt(h, 16);
  }
  private string(): string {
    const s = this.s;
    this.i++;
    let out = '';
    let start = this.i;
    for (;;) {
      if (this.i >= s.length) this.fail('unterminated string');
      const c = s.charCodeAt(this.i);
      if (c === 0x22) break;
      if (c < 0x20) this.fail('control character in string');
      if (c !== 0x5c) {
        this.i++;
        continue;
      }
      out += s.slice(start, this.i);
      const e = s[this.i + 1];
      this.i += 2;
      switch (e) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          const u = this.hex4(this.i);
          this.i += 4;
          if (u >= 0xd800 && u <= 0xdbff && s[this.i] === '\\' && s[this.i + 1] === 'u') {
            const l = this.hex4(this.i + 2);
            if (l >= 0xdc00 && l <= 0xdfff) {
              out += String.fromCharCode(u, l);
              this.i += 6;
              break;
            }
          }
          // an unpaired surrogate decodes to U+FFFD, as in Go
          out += u >= 0xd800 && u <= 0xdfff ? '\ufffd' : String.fromCharCode(u);
          break;
        }
        default:
          this.fail('invalid escape');
      }
      start = this.i;
    }
    out += s.slice(start, this.i);
    this.i++;
    return out;
  }
  private number(): number | bigint {
    const re = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
    re.lastIndex = this.i;
    const m = re.exec(this.s);
    if (!m) this.fail('invalid character');
    this.i += m[0].length;
    const n = Number(m[0]);
    if (m[1] === undefined && m[2] === undefined && !Number.isSafeInteger(n)) return BigInt(m[0]);
    return n;
  }
}

/**
 * Parse JSON keeping what Go wrote: an object is an OrderedObject (its
 * key order kept), an integer literal outside the safe range a bigint.
 * marshal(go.any, parseOrdered(s)) reproduces a Go-written s.
 */
export function parseOrdered(text: string): unknown {
  return new Parser(text).top().value;
}

/** json.Unmarshal into a value of type t (see the file comment for the subset). */
export function decode<T>(t: GoType<T>, text: string): T {
  const p = new Parser(text);
  const { value, span } = p.top();
  return conv(t, value, span, text, p.spans) as T;
}

function unmarshalErr(t: GoType, v: unknown): GoJSONError {
  const what = v === null ? 'null' : Array.isArray(v) ? 'array' : v instanceof OrderedObject ? 'object' : typeof v;
  return new GoJSONError(`json: cannot unmarshal ${what} into Go value of kind ${t.kind}${t.name ? ' (' + t.name + ')' : ''}`);
}

/** interface{} decoding: objects become plain objects, numbers float64. */
function dyn(v: unknown): unknown {
  if (typeof v === 'bigint') return Number(v);
  if (Array.isArray(v)) return v.map(dyn);
  if (v instanceof OrderedObject) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of v.entries) setKey(o, k, dyn(x));
    return o;
  }
  return v;
}

function setKey(o: Record<string, unknown>, k: string, v: unknown): void {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
}

const INT_LITERAL = /^-?(?:0|[1-9]\d*)$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

/** An integer field's value: an integer literal in int64 (uint64) range, as Go's ParseInt/ParseUint take it. */
function intValue(t: GoType, lit: string): number | bigint {
  const b = INT_LITERAL.test(lit) ? BigInt(lit) : undefined;
  if (b === undefined || (t.kind === 'uint' ? b < 0n || b > UINT64_MAX : b < INT64_MIN || b > INT64_MAX)) {
    throw new GoJSONError(`json: cannot unmarshal number ${lit} into Go value of kind ${t.kind}`);
  }
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/** A float field's value: finite in its width (float32 rounded), as ParseFloat takes it. */
function floatValue(t: GoType, lit: string): number {
  let n = Number(lit);
  if (t.bits === 32) n = Math.fround(n);
  if (!Number.isFinite(n)) throw new GoJSONError(`json: cannot unmarshal number ${lit} into Go value of kind float${t.bits ?? 64}`);
  return n;
}

const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** base64.StdEncoding.Decode: padding required, \r and \n ignored. */
function decodeBase64(s: string): Uint8Array {
  const t = s.replace(/[\r\n]/g, '');
  const pad = t.endsWith('==') ? 2 : t.endsWith('=') ? 1 : 0;
  const body = t.slice(0, t.length - pad);
  if (t.length % 4 !== 0 || [...body].some((c) => !B64_INDEX.has(c))) throw new GoJSONError(`json: illegal base64 data: ${JSON.stringify(s)}`);
  const out = new Uint8Array((body.length * 3) >> 2);
  let acc = 0;
  let bitsHeld = 0;
  let o = 0;
  for (const c of body) {
    acc = (acc << 6) | B64_INDEX.get(c)!;
    bitsHeld += 6;
    if (bitsHeld >= 8) {
      bitsHeld -= 8;
      out[o++] = (acc >> bitsHeld) & 0xff;
    }
  }
  return out.subarray(0, o);
}

/** The zero value a Go map element decoded from null keeps. */
function zeroOf(t: GoType): unknown {
  switch (t.kind) {
    case 'string':
      return '';
    case 'bool':
      return false;
    case 'int':
    case 'uint':
    case 'duration':
    case 'float':
      return 0;
    case 'time':
      return GO_ZERO_TIME;
    case 'struct':
      return {};
    case 'array':
      return new Array(t.len).fill(undefined);
  }
  return null;
}

/**
 * encoding/json's field-name folding: ASCII letters upper-cased, any other
 * rune replaced by the smallest rune of its case-folding orbit (approximated
 * from the JS single-code-point case mappings).
 */
function foldKey(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) {
      out += c >= 0x61 && c <= 0x7a ? String.fromCharCode(c - 32) : ch;
      continue;
    }
    let best = c;
    const seen = new Set<string>([ch]);
    const queue = [ch];
    while (queue.length) {
      const x = queue.pop()!;
      for (const y of [x.toUpperCase(), x.toLowerCase()]) {
        if ([...y].length !== 1 || seen.has(y)) continue;
        seen.add(y);
        queue.push(y);
        best = Math.min(best, y.codePointAt(0)!);
      }
    }
    out += String.fromCodePoint(best);
  }
  return out;
}

/**
 * Decode v into Go type t. prev is the value already there (a duplicate key
 * decodes into it, as Go decodes into the existing value): a struct, a
 * pointer's target and a slice's elements are reused, a map keeps its
 * entries (each element starting from zero), null leaves a non-nilable
 * value as it was.
 */
function conv(t: GoType, v: unknown, span: Span, text: string, spans: WeakMap<object, Span[]>, prev?: unknown): unknown {
  switch (t.kind) {
    case 'ptr':
      return v === null ? null : conv(t.elem!, v, span, text, spans, prev ?? undefined);
    case 'raw':
      return new GoRawJSON(text.slice(span[0], span[1]));
    case 'any':
      return dyn(v);
  }
  if (v === null) return t.kind === 'slice' || t.kind === 'map' || t.kind === 'bytes' ? null : prev;
  switch (t.kind) {
    case 'string':
      if (typeof v === 'string') return v;
      break;
    case 'bytes':
      if (typeof v === 'string') return decodeBase64(v);
      break;
    case 'time':
      if (typeof v === 'string') {
        formatTime(v);
        return v;
      }
      break;
    case 'bool':
      if (typeof v === 'boolean') return v;
      break;
    case 'int':
    case 'uint':
    case 'duration':
      if (typeof v === 'number' || typeof v === 'bigint') return intValue(t, text.slice(span[0], span[1]));
      break;
    case 'float':
      if (typeof v === 'number' || typeof v === 'bigint') return floatValue(t, text.slice(span[0], span[1]));
      break;
    case 'slice':
    case 'array':
      if (Array.isArray(v)) {
        const sp = spans.get(v)!;
        const before = Array.isArray(prev) ? prev : [];
        if (t.kind === 'slice') return v.map((x, i) => conv(t.elem!, x, sp[i]!, text, spans, before[i]));
        return Array.from({ length: t.len! }, (_, i) => (i < v.length ? conv(t.elem!, v[i], sp[i]!, text, spans, before[i]) : undefined));
      }
      break;
    case 'map':
      if (v instanceof OrderedObject) {
        const sp = spans.get(v)!;
        const o: Record<string, unknown> = {};
        if (prev && typeof prev === 'object') for (const k of Object.keys(prev)) setKey(o, k, (prev as Record<string, unknown>)[k]);
        v.entries.forEach(([k, x], i) => {
          const val = conv(t.elem!, x, sp[i]!, text, spans);
          setKey(o, k, val === undefined ? zeroOf(t.elem!) : val);
        });
        return o;
      }
      break;
    case 'struct':
      if (v instanceof OrderedObject) return convStruct(t, v, text, spans, prev);
      break;
  }
  throw unmarshalErr(t, v);
}

const JSON_SPACE = /^[ \t\n\r]|[ \t\n\r]$/;

function convStruct(t: GoType, v: OrderedObject, text: string, spans: WeakMap<object, Span[]>, prev?: unknown): Record<string, unknown> {
  const fields = t.fields!();
  const byName = new Map(fields.map((f) => [f.name, f]));
  const byFold = new Map<string, GoField>();
  for (const f of fields) if (!byFold.has(foldKey(f.name))) byFold.set(foldKey(f.name), f);
  const got = new Map<string, unknown>();
  if (prev && typeof prev === 'object') for (const f of fields) if ((prev as Record<string, unknown>)[f.name] !== undefined) got.set(f.name, (prev as Record<string, unknown>)[f.name]);
  const sp = spans.get(v)!;
  v.entries.forEach(([k, x], i) => {
    const f = byName.get(k) ?? byFold.get(foldKey(k));
    if (!f) return;
    let val: unknown;
    if (f.string && quotable(f.type) && x !== null) {
      // `,string`: the value is a JSON string holding exactly one literal
      if (typeof x !== 'string') throw new GoJSONError(`json: invalid use of ,string struct tag, trying to unmarshal unquoted value into ${f.name}`);
      if (x === '' || JSON_SPACE.test(x)) throw new GoJSONError(`json: invalid use of ,string struct tag, trying to unmarshal ${JSON.stringify(x)} into ${f.name}`);
      const inner = new Parser(x);
      const r = inner.top();
      if (r.value instanceof OrderedObject || Array.isArray(r.value)) throw new GoJSONError(`json: invalid use of ,string struct tag, trying to unmarshal ${JSON.stringify(x)} into ${f.name}`);
      val = conv(f.type, r.value, r.span, x, inner.spans, got.get(f.name));
    } else {
      val = conv(f.type, x, sp[i]!, text, spans, got.get(f.name));
    }
    if (val !== undefined) got.set(f.name, val);
    else got.delete(f.name);
  });
  const out: Record<string, unknown> = {};
  for (const f of fields) if (got.has(f.name)) setKey(out, f.name, got.get(f.name));
  return out;
}
