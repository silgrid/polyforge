// JSON read and written by a type's descriptor (gotype.ts), so that the bodies pf and the station exchange with AIHub
// keep every field: an unset one is written as its zero value unless its descriptor omits it when empty.
// Reading drops the fields the type does not name, and a null where the type takes none reads as absent.

import { byteText, GoRawJSON } from '@polyforge/kernel';
import { OrderedObject, type GoType } from './gotype.ts';

/** An unset time in a record. */
export const GO_ZERO_TIME = '0001-01-01T00:00:00Z';

/** RFC 3339 in UTC, the fraction without trailing zeros. */
export function formatTime(at: Date): string {
  return at.toISOString().replace(/\.?0+Z$/, 'Z');
}

/** A value inside an untyped body that is written by its type. */
export class GoTyped<T = unknown> {
  readonly type: GoType<T>;
  readonly value: T;
  constructor(type: GoType<T>, value: T) {
    this.type = type;
    this.value = value;
  }
  toJSON(): unknown {
    return plain(this.type, this.value);
  }
}

function isEmpty(t: GoType, v: unknown): boolean {
  switch (t.kind) {
    case 'struct':
    case 'time':
      return false;
    // a null attribute value is what deletes the key
    case 'raw':
      return v === undefined || (v instanceof GoRawJSON && v.text === '');
    // a pointer to an empty list says "clear it"
    case 'ptr':
    case 'any':
      return v === undefined || v === null;
    case 'map':
      return !v || Object.keys(v).length === 0;
    case 'slice':
    case 'bytes':
      return !v || (v as { length: number }).length === 0;
    default:
      return !v;
  }
}

/** What JSON.stringify writes for `v` as a `t`. */
function plain(t: GoType, v: unknown): unknown {
  switch (t.kind) {
    case 'string':
      return v ?? '';
    case 'bool':
      return v ?? false;
    case 'int':
    case 'float':
      return Number(v ?? 0);
    case 'time':
      return v ?? GO_ZERO_TIME;
    case 'bytes':
      return v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') : v ?? null;
    case 'any':
    case 'raw':
      return v ?? null;
    case 'ptr':
      return v == null ? null : plain(t.elem!, v);
    case 'slice':
      return v == null ? null : (v as unknown[]).map(x => plain(t.elem!, x));
    case 'map':
      return v == null ? null : Object.fromEntries(Object.entries(v).filter(e => e[1] !== undefined).map(([k, x]) => [k, plain(t.elem!, x)]));
    case 'struct': {
      const from = (v ?? {}) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const f of t.fields!()) {
        if (!(f.omitempty && isEmpty(f.type, from[f.name]))) out[f.name] = plain(f.type, from[f.name]);
      }
      return out;
    }
  }
}

export function marshal<T>(t: GoType<T>, v: T): string {
  return JSON.stringify(plain(t, v));
}

const wanted = {
  string: 'a string', time: 'a time', bytes: 'base64 text', bool: 'a boolean', int: 'an integer', float: 'a number',
  slice: 'a list', map: 'an object', struct: 'an object',
};

/** The refusal of a value of the wrong kind; `at` is the field's path, '' for the whole document. */
export function wrongKind(at: string, want: string, got: unknown): Error {
  const is = got === null ? 'null' : Array.isArray(got) ? 'a list' : typeof got === 'object' ? 'an object' : `a ${typeof got}`;
  return new Error(`${at && at + ': '}expected ${want}, got ${is}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function conv(t: GoType, v: unknown, at: string): unknown {
  if (t.kind === 'any') return v;
  if (t.kind === 'raw') return new GoRawJSON(JSON.stringify(v));
  if (v === null) return t.kind === 'ptr' || t.kind === 'slice' || t.kind === 'map' || t.kind === 'bytes' ? null : undefined;
  const member = (k: string) => (at ? `${at}.${k}` : k);
  switch (t.kind) {
    case 'ptr':
      return conv(t.elem!, v, at);
    case 'string':
    case 'time':
      if (typeof v === 'string') return v;
      break;
    case 'bytes':
      if (typeof v === 'string') return new Uint8Array(Buffer.from(v, 'base64'));
      break;
    case 'bool':
      if (typeof v === 'boolean') return v;
      break;
    case 'int':
      if (Number.isInteger(v)) return v;
      break;
    case 'float':
      if (typeof v === 'number') return v;
      break;
    case 'slice':
      if (Array.isArray(v)) return v.map((x, i) => conv(t.elem!, x, `${at}[${i}]`));
      break;
    case 'map':
      if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, conv(t.elem!, x, member(k))]));
      break;
    case 'struct':
      if (isObject(v)) {
        const out: Record<string, unknown> = {};
        for (const f of t.fields!()) {
          const x = v[f.name] === undefined ? undefined : conv(f.type, v[f.name], member(f.name));
          if (x !== undefined) out[f.name] = x;
        }
        return out;
      }
  }
  throw wrongKind(at, wanted[t.kind], v);
}

export function decode<T>(t: GoType<T>, text: string): T {
  return conv(t, JSON.parse(text), '') as T;
}

/** The top-level members, each to be embedded or read on its own. A null document has none. */
export function rawMembers(source: string): Record<string, GoRawJSON> {
  const doc: unknown = JSON.parse(source);
  const result: Record<string, GoRawJSON> = Object.create(null);
  if (doc === null) return result;
  if (!isObject(doc)) throw new Error('expected a JSON object');
  for (const [k, v] of Object.entries(doc)) result[k] = new GoRawJSON(JSON.stringify(v));
  return result;
}

/** One member that is a string, or left out (null reads so too). */
export function replyString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw wrongKind('', wanted.string, value);
  return value;
}

/** One member that is an integer, or left out (null reads so too). */
export function replyCount(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (!Number.isInteger(value)) throw wrongKind('', wanted.int, value);
  return value as number;
}

// The rest goes with its last caller.

export function encodeDocument(v: unknown): string {
  return JSON.stringify(v ?? null, (_, x) => (x instanceof Map ? Object.fromEntries(x) : typeof x === 'bigint' ? Number(x) : x));
}

export function quote(s: string | Uint8Array): string {
  return JSON.stringify(typeof s === 'string' ? s : byteText(s));
}

export function indent(src: string, _prefix: string, ind: string): string {
  return JSON.stringify(JSON.parse(src), null, ind);
}

export function compact(src: string): string {
  return JSON.stringify(JSON.parse(src));
}

/** Every object an OrderedObject. */
export function parseOrdered(text: string): unknown {
  const ordered = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(ordered);
    return isObject(v) ? new OrderedObject(Object.entries(v).map(([k, x]) => [k, ordered(x)])) : v;
  };
  return ordered(JSON.parse(text));
}
