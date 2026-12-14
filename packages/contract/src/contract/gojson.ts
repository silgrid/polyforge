// gojson.ts — JSON as Go's encoding/json (v1) writes and reads it, over the
// native JSON (polyforge#286 dev.29 A0; dev.30 COMPAT: JSON.stringify and
// JSON.parse underneath). The descriptor (gotype.ts) says what a JS value
// cannot: struct field order, omitempty, nil against empty, time.Time,
// []byte, json.RawMessage and interface{}.
//
// - marshal = json.Marshal, marshalIndent = json.MarshalIndent, encodeLine =
//   json.Encoder.Encode (a trailing newline; escapeHTML false is
//   SetEscapeHTML(false)), indent = json.Indent, compact = the compaction a
//   json.RawMessage gets inside Marshal.
// - Strings are JSON.stringify's with Go's spelling on top: `<` `>` `&` as
//   \u003c \u003e \u0026 unless escapeHTML is false, U+2028/U+2029 always
//   escaped, a lone surrogate as \ufffd. A Uint8Array in a string slot is a Go
//   string's raw bytes.
// - Typed values follow their descriptor: undefined is the Go zero value;
//   time.Time is RFC 3339 with nanoseconds, []byte base64. An untyped value
//   (go.any) is Go's interface{}: number → float64, a plain object or a Map →
//   map (keys in code point order, as Go sorts the UTF-8 bytes), an
//   OrderedObject in its own order, a GoTyped by its type, a GoRawJSON
//   compacted, a Date a time.Time, a Uint8Array []byte. NaN and ±Infinity
//   are an error, as in Go.
// - decode = json.Unmarshal into a typed value: unknown fields dropped; an
//   exact, then a case-insensitive field match; null leaves a non-nilable
//   field as it was and makes a nilable one nil, a null map element is the
//   element's zero; integers must be integer literals in int64/uint64 range
//   (beyond 2^53 a bigint), floats finite; times valid RFC 3339; []byte
//   base64; interface{} gets plain objects and float64 numbers; a
//   RawMessage keeps its source text. A duplicate key decodes into the value
//   already there (struct, pointer target and slice elements merge, a map
//   keeps its other entries).

import { byteText, GoRawJSON } from '../../../kernel/src/index.ts';
import { GoTyped, OrderedObject, type GoField, type GoType } from './gotype.ts';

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

const u4 = (c: string) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
// over JSON.stringify's output: an escaped backslash is passed over, a lone surrogate's escape is \ufffd
const GO_ESCAPES = /\\\\|\\ud[89a-f][0-9a-f]{2}|[<>&\u2028\u2029]/g;
const GO_ESCAPES_NO_HTML = /\\\\|\\ud[89a-f][0-9a-f]{2}|[\u2028\u2029]/g;
const goEscape = (m: string) => (m === '\\\\' ? m : m.length > 1 ? '\\ufffd' : u4(m));

/** A JSON string literal, as Go writes a string (or a Go string's raw bytes). */
export function quote(s: string | Uint8Array, escapeHTML = true): string {
  return JSON.stringify(typeof s === 'string' ? s : byteText(s)).replace(escapeHTML ? GO_ESCAPES : GO_ESCAPES_NO_HTML, goEscape);
}

/** A float64 as encoding/json writes it: JS's shortest form has Go's cutoffs and exponent spelling; -0 is kept. */
function formatFloat(n: number): string {
  if (!Number.isFinite(n)) throw new GoJSONError(`json: unsupported value: ${n}`);
  return Object.is(n, -0) ? '-0' : String(n);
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
  const leap = y! % 4 === 0 && (y! % 100 !== 0 || y! % 400 === 0);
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

/** base64.StdEncoding (padded), as encoding/json writes []byte. */
const base64 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('base64');

function typeErr(t: GoType, v: unknown): GoJSONError {
  const what = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  return new GoJSONError(`json: cannot encode a JS ${what} as Go ${t.kind}${t.name ? ' ' + t.name : ''}`);
}

function integer(t: GoType, v: unknown): string {
  if (v === undefined) return '0';
  if ((typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))) && !(t.kind === 'uint' && v < 0)) {
    return Object.is(v, -0) ? '0' : BigInt(v).toString();
  }
  throw typeErr(t, v);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

// The wire order places surrogate pairs and escaped bytes after BMP text.
const keyRank = (unit: number) => unit >= 0xd800 && unit <= 0xdfff ? unit + 0x10000 : unit;
function compareGo(a: string, b: string): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return keyRank(a.charCodeAt(i)) - keyRank(b.charCodeAt(i));
  }
  return a.length - b.length;
}

function encMap(v: unknown, h: boolean, elem: (x: unknown) => string, type?: GoType): string {
  let entries: [string, unknown][];
  if (v instanceof Map) entries = [...v].map(([k, x]) => [String(k), x]);
  else if (isPlainObject(v)) entries = Object.entries(v);
  else throw typeErr(type ?? { kind: 'any' }, v);
  entries = entries.filter((e) => e[1] !== undefined).sort((a, b) => compareGo(a[0], b[0]));
  return '{' + entries.map(([k, x]) => quote(k, h) + ':' + elem(x)).join(',') + '}';
}

export function encodeDocument(v: unknown, h = true): string {
  if (v === undefined || v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      return formatFloat(v);
    case 'bigint':
      return v.toString();
    case 'string':
      return quote(v, h);
  }
  if (Array.isArray(v)) return '[' + v.map((x) => encodeDocument(x, h)).join(',') + ']';
  if (v instanceof GoRawJSON) return compact(v.text, h);
  if (v instanceof GoTyped) return enc(v.type, v.value, h);
  if (v instanceof OrderedObject) {
    return '{' + v.entries.filter((e) => e[1] !== undefined).map(([k, x]) => quote(k, h) + ':' + encodeDocument(x, h)).join(',') + '}';
  }
  if (v instanceof Date) return quote(formatTime(v), h);
  if (v instanceof Uint8Array) return '"' + base64(v) + '"';
  return encMap(v, h, (x) => encodeDocument(x, h));
}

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
    case 'struct':
    case 'time':
      return false;
  }
}

function encStruct(t: GoType, v: unknown, h: boolean): string {
  if (v === undefined) v = {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw typeErr(t, v);
  const obj = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const f of t.fields!() as readonly GoField[]) {
    const fv = obj[f.name];
    if (f.omitempty && isEmpty(f.type, fv)) continue;
    parts.push(quote(f.name, h) + ':' + enc(f.type, fv, h));
  }
  return '{' + parts.join(',') + '}';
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
      if (typeof v === 'number' || typeof v === 'bigint') return formatFloat(Number(v));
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
    case 'map':
      if (v === undefined || v === null) return 'null';
      return encMap(v, h, (x) => enc(t.elem!, x, h), t);
    case 'any':
      return encodeDocument(v, h);
    case 'raw':
      return v === undefined ? 'null' : encodeDocument(v, h);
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

/** A syntax error is a GoJSONError, as Go refuses invalid JSON (never a silent re-spacing). */
function valid(src: string): void {
  try {
    JSON.parse(src);
  } catch (e) {
    throw new GoJSONError(`json: ${(e as Error).message}`);
  }
}

const STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/y;
const SCALAR = /[^ \t\n\r,:\]}]+/y;
const TOKENS = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^ \t\n\r{}[\],:"]+/g;

/**
 * json.Indent: leading space dropped, trailing space kept, `{}` and `[]`
 * stay empty, `": "` after a key, string contents untouched.
 */
export function indent(src: string, prefix: string, ind: string): string {
  valid(src);
  const toks = src.match(TOKENS) ?? [];
  const nl = (d: number) => '\n' + prefix + ind.repeat(d);
  let out = '';
  let depth = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t === '{' || t === '[') out += toks[i + 1] === (t === '{' ? '}' : ']') ? t + toks[++i] : t + nl(++depth);
    else if (t === '}' || t === ']') out += nl(--depth) + t;
    else if (t === ',') out += ',' + nl(depth);
    else out += t === ':' ? ': ' : t;
  }
  return out + /[ \t\r\n]*$/.exec(src)![0];
}

/**
 * The compaction encoding/json gives a json.RawMessage (and a Marshaler's
 * output): space outside strings dropped; with escapeHTML, `<` `>` `&` and
 * U+2028/U+2029 escaped; every other byte, existing escapes included, kept.
 */
export function compact(src: string, escapeHTML = true): string {
  valid(src);
  const out = src.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|[ \t\n\r]+/g, (m) => (m[0] === '"' ? m : ''));
  return escapeHTML ? out.replace(/[<>&\u2028\u2029]/g, u4) : out;
}

// ---- parsing ---------------------------------------------------------------

type Span = [number, number];
const INT_LITERAL = /^-?(?:0|[1-9]\d*)$/;

/**
 * A JSON text (JSON.parse has judged it) as Go sees it: an object is an
 * OrderedObject (its key order kept), an integer literal outside the safe
 * range a bigint; spans keeps each container's members' source spans (what
 * a RawMessage keeps).
 */
class Tree {
  readonly spans = new WeakMap<object, Span[]>();
  private readonly s: string;
  private i = 0;
  constructor(s: string) {
    valid(s);
    this.s = s;
  }
  private ws(): void {
    while (this.i < this.s.length && ' \t\n\r'.includes(this.s[this.i]!)) this.i++;
  }
  top(): { value: unknown; span: Span } {
    this.ws();
    const start = this.i;
    return { value: this.value(), span: [start, this.i] };
  }
  private value(): unknown {
    const s = this.s;
    const c = s[this.i];
    if (c === '{' || c === '[') {
      const obj = c === '{';
      const items: unknown[] = [];
      const spans: Span[] = [];
      this.i++;
      this.ws();
      if (s[this.i] === (obj ? '}' : ']')) this.i++;
      else {
        do {
          this.ws();
          const key = obj ? this.value() : undefined;
          if (obj) {
            this.ws();
            this.i++; // ':'
            this.ws();
          }
          const start = this.i;
          const v = this.value();
          spans.push([start, this.i]);
          items.push(obj ? [key, v] : v);
          this.ws();
        } while (s[this.i++] === ',');
      }
      const node = obj ? new OrderedObject(items as [string, unknown][]) : items;
      this.spans.set(node, spans);
      return node;
    }
    const re = c === '"' ? STRING : SCALAR;
    re.lastIndex = this.i;
    const tok = re.exec(s)![0];
    this.i += tok.length;
    if (c === '"') return tok.includes('\\') ? JSON.parse(tok) : tok.slice(1, -1);
    if (tok === 'true' || tok === 'false' || tok === 'null') return tok === 'null' ? null : tok === 'true';
    const n = Number(tok);
    return Number.isSafeInteger(n) || !INT_LITERAL.test(tok) ? n : BigInt(tok);
  }
}

/**
 * Parse JSON keeping what Go wrote: an object is an OrderedObject (its
 * key order kept), an integer literal outside the safe range a bigint.
 * marshal(go.any, parseOrdered(s)) reproduces a Go-written s.
 */
export function parseOrdered(text: string): unknown {
  return new Tree(text).top().value;
}

/**
 * The top-level members of a JSON object as raw spans, one json.RawMessage
 * per member: the replies that embed JSON which must not be re-encoded (the
 * claim and memory replies). The parser validates the document and reads
 * the names; only the value spans are needed. A null document has none
 * ({}), a non-object is a loud failure.
 */
export function rawMembers(source: string): Record<string, GoRawJSON> {
  const doc = parseOrdered(source);
  if (doc === null) return {};
  if (!(doc instanceof OrderedObject)) throw new Error('expected a JSON object');
  const result: Record<string, GoRawJSON> = Object.create(null);
  let depth = 0, start = 0, member = 0;
  for (const { 0: token, index } of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g)) {
    if (depth === 1 && token === ':') start = index + 1;
    if (depth === 1 && (token === ',' || token === '}') && start) {
      const [key] = doc.entries[member++]!;
      result[key] = new GoRawJSON(source.slice(start, index).trim());
    }
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth--;
  }
  return result;
}

/** The lenient `_ = json.Unmarshal(raw, &s)` read of one member: the string, a null left out (undefined), another kind Go's unmarshal error. */
export function replyString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new Error('json: cannot unmarshal ' + (Array.isArray(value) ? 'array' : typeof value) + ' into Go value of kind string');
  return value;
}

/** The lenient `_ = json.Unmarshal(raw, &n)` read of one int64 member: the integer, a null left out (undefined), anything else a loud failure. */
export function replyCount(value: unknown): bigint | number | undefined {
  if (value == null) return undefined;
  if ((typeof value === 'bigint' || typeof value === 'number' && Number.isInteger(value)) && BigInt.asIntN(64, BigInt(value)) === BigInt(value)) return value;
  throw new Error('expected a signed integer');
}

/** json.Unmarshal into a value of type t (see the file comment). */
export function decode<T>(t: GoType<T>, text: string): T {
  const p = new Tree(text);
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
  if (v instanceof OrderedObject) return Object.fromEntries(v.entries.map(([k, x]) => [k, dyn(x)]));
  return v;
}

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

/** A float field's value: finite, as ParseFloat takes it. */
function floatValue(lit: string): number {
  const n = Number(lit);
  if (!Number.isFinite(n)) throw new GoJSONError(`json: cannot unmarshal number ${lit} into Go value of kind float64`);
  return n;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** base64.StdEncoding.Decode: padding required, \r and \n ignored. */
function decodeBase64(s: string): Uint8Array {
  const t = s.replace(/[\r\n]/g, '');
  if (!BASE64.test(t)) throw new GoJSONError(`json: illegal base64 data: ${JSON.stringify(s)}`);
  return new Uint8Array(Buffer.from(t, 'base64'));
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
  }
  return null;
}

/**
 * Decode v (its source text at span) into Go type t over prev, the value a
 * duplicate key left there: null leaves a non-nilable value as it was.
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
      if (typeof v === 'number' || typeof v === 'bigint') return floatValue(text.slice(span[0], span[1]));
      break;
    case 'slice':
      if (Array.isArray(v)) {
        const sp = spans.get(v)!;
        const before = Array.isArray(prev) ? prev : [];
        return v.map((x, i) => conv(t.elem!, x, sp[i]!, text, spans, before[i]));
      }
      break;
    case 'map':
      if (v instanceof OrderedObject) {
        const sp = spans.get(v)!;
        const entries = v.entries.map(([k, x], i) => [k, conv(t.elem!, x, sp[i]!, text, spans) ?? zeroOf(t.elem!)]);
        return Object.fromEntries([...Object.entries(prev ?? {}), ...entries]);
      }
      break;
    case 'struct':
      if (v instanceof OrderedObject) return convStruct(t, v, text, spans, prev);
      break;
  }
  throw unmarshalErr(t, v);
}

/** A struct's fields by exact name, then by case-folded name (the first field of each). */
const fieldIndex = new WeakMap<GoType, [Map<string, GoField>, Map<string, GoField>]>();
// Go's field-name fold, near enough: upper then lower case (ſ and the Kelvin sign fold to s and k)
const fold = (s: string) => s.toUpperCase().toLowerCase();

function fieldOf(t: GoType, key: string): GoField | undefined {
  let idx = fieldIndex.get(t);
  if (!idx) {
    const fields = t.fields!();
    const folded = new Map<string, GoField>();
    for (const f of fields) if (!folded.has(fold(f.name))) folded.set(fold(f.name), f);
    idx = [new Map(fields.map((f) => [f.name, f])), folded];
    fieldIndex.set(t, idx);
  }
  return idx[0].get(key) ?? idx[1].get(fold(key));
}

function convStruct(t: GoType, v: OrderedObject, text: string, spans: WeakMap<object, Span[]>, prev: unknown): Record<string, unknown> {
  const sp = spans.get(v)!;
  const got = new Map(Object.entries(prev ?? {}).filter((e) => e[1] !== undefined));
  v.entries.forEach(([k, x], i) => {
    const f = fieldOf(t, k);
    if (!f) return;
    const val = conv(f.type, x, sp[i]!, text, spans, got.get(f.name));
    if (val !== undefined) got.set(f.name, val);
  });
  const out: Record<string, unknown> = {};
  for (const f of t.fields!()) if (got.has(f.name)) out[f.name] = got.get(f.name);
  return out;
}
