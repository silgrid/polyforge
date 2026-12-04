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
//   needs: unknown fields dropped, exact then case-insensitive field match,
//   null leaves a non-nilable field at its zero value, interface{} gets
//   plain objects and float64 numbers, a RawMessage keeps its text).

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
  if (!Number.isFinite(n)) throw new GoJSONError(`json: unsupported value: ${n}`);
  if (bits === 32) n = Math.fround(n);
  if (n === 0) return Object.is(n, -0) ? '-0' : '0';
  // float64: JS's Number→String is the shortest round-trip form with the
  // same cutoffs (exponent below 1e-6 and from 1e21) and exponent spelling
  if (bits === 64) return String(n);
  // float32: the shortest decimal that rounds back to the same float32
  let mant = '';
  let exp = 0;
  for (let p = 1; p <= 9; p++) {
    const s = n.toExponential(p - 1);
    if (Math.fround(Number(s)) === n) {
      const e = s.indexOf('e');
      mant = s.slice(0, e);
      exp = Number(s.slice(e + 1));
      break;
    }
  }
  const neg = mant.startsWith('-') ? '-' : '';
  const digits = mant.replace('-', '').replace('.', '').replace(/0+$/, '') || '0';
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

/** reflect.Value.IsZero / an IsZero method (omitzero). */
function isZero(t: GoType, v: unknown): boolean {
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
      return isZeroTime(v);
    case 'array':
      return v === undefined || (v as unknown[]).every((x) => isZero(t.elem!, x));
    case 'struct':
      return v === undefined || t.fields!().every((f) => isZero(f.type, (v as Record<string, unknown>)[f.name]));
  }
}

/** The `,string` option: a scalar's encoding written as a JSON string. */
function quoted(t: GoType, s: string): string {
  let k = t;
  while (k.kind === 'ptr') k = k.elem!;
  if (s === 'null') return s;
  if (k.kind === 'string') return quote(s, false);
  if (k.kind === 'bool' || k.kind === 'int' || k.kind === 'uint' || k.kind === 'float') return '"' + s + '"';
  return s;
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
    if (f.string) s = quoted(f.type, s);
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

function conv(t: GoType, v: unknown, span: Span, text: string, spans: WeakMap<object, Span[]>): unknown {
  switch (t.kind) {
    case 'ptr':
      return v === null ? null : conv(t.elem!, v, span, text, spans);
    case 'raw':
      return new GoRawJSON(text.slice(span[0], span[1]));
    case 'any':
      return dyn(v);
  }
  if (v === null) {
    // null leaves a non-nilable value at its zero, and makes a nilable one nil
    return t.kind === 'slice' || t.kind === 'map' || t.kind === 'bytes' ? null : undefined;
  }
  switch (t.kind) {
    case 'string':
    case 'bytes':
      if (typeof v === 'string') return v;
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
      if (typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))) return v;
      break;
    case 'float':
      if (typeof v === 'number' || typeof v === 'bigint') return Number(v);
      break;
    case 'slice':
    case 'array':
      if (Array.isArray(v)) {
        const sp = spans.get(v)!;
        const out = v.map((x, i) => conv(t.elem!, x, sp[i]!, text, spans));
        if (t.kind === 'array') {
          out.length = t.len!;
          return Array.from(out);
        }
        return out;
      }
      break;
    case 'map':
      if (v instanceof OrderedObject) {
        const sp = spans.get(v)!;
        const o: Record<string, unknown> = {};
        v.entries.forEach(([k, x], i) => setKey(o, k, conv(t.elem!, x, sp[i]!, text, spans)));
        return o;
      }
      break;
    case 'struct':
      if (v instanceof OrderedObject) return convStruct(t, v, text, spans);
      break;
  }
  throw unmarshalErr(t, v);
}

function convStruct(t: GoType, v: OrderedObject, text: string, spans: WeakMap<object, Span[]>): Record<string, unknown> {
  const fields = t.fields!();
  const byName = new Map(fields.map((f) => [f.name, f]));
  const byFold = new Map<string, GoField>();
  for (const f of fields) if (!byFold.has(f.name.toLowerCase())) byFold.set(f.name.toLowerCase(), f);
  const got = new Map<string, unknown>();
  const sp = spans.get(v)!;
  v.entries.forEach(([k, x], i) => {
    const f = byName.get(k) ?? byFold.get(k.toLowerCase());
    if (!f) return;
    let val: unknown;
    if (f.string && typeof x === 'string') {
      const inner = new Parser(x);
      const r = inner.top();
      val = conv(f.type, r.value, r.span, x, inner.spans);
    } else {
      val = conv(f.type, x, sp[i]!, text, spans);
    }
    if (val !== undefined) got.set(f.name, val);
  });
  const out: Record<string, unknown> = {};
  for (const f of fields) if (got.has(f.name)) setKey(out, f.name, got.get(f.name));
  return out;
}
