// shared.ts — the small Go pieces only the execution-plane verbs use
// (polyforge#286 dev.29 C5): the lenient json.Unmarshal the verbs ignore
// errors of, closeName, the Go time/fmt formatting the renderers need. What
// other verbs share too (display name, waiting-for text, readValueOrStdin,
// laneOf) is src/shared since CDEDUP.

import { cli, decode, encodeDocument, OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { GoRawJSON } from '@polyforge/kernel';
import type { RawJSON } from '@polyforge/execution';
import { displayName } from './wi.ts';

/** The text of a raw body (empty for none). */
export function text(raw: Uint8Array | null | undefined): string {
  return raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';
}

/**
 * `_ = json.Unmarshal(raw, &v)` for a struct: the decoded value, or the
 * zero struct ({}) when the body does not decode (Go's partial fill on a
 * type mismatch is not reproduced: a mismatched body reads as empty).
 */
export function decodeLoose<T>(read: (source: string) => T, raw: Uint8Array | null | undefined): Partial<T> {
  try {
    const v = read(text(raw));
    return (v ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}

// The claim and memory replies embed JSON that must not be re-encoded. The contract
// parser validates the document and reads names; only top-level value spans are needed.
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

export function replyFields(source: string): Record<string, unknown> {
  const doc = parseOrdered(source);
  if (doc === null) return {};
  if (!(doc instanceof OrderedObject)) throw new Error('expected a JSON object');
  return Object.fromEntries(doc.entries.map(([key, value]) => [key.toLowerCase(), value]));
}

export function replyString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new Error('json: cannot unmarshal ' + (Array.isArray(value) ? 'array' : typeof value) + ' into Go value of kind string');
  return value;
}

export function replyCount(value: unknown): bigint | number | undefined {
  if (value == null) return undefined;
  if ((typeof value === 'bigint' || typeof value === 'number' && Number.isInteger(value)) && BigInt.asIntN(64, BigInt(value)) === BigInt(value)) return value;
  throw new Error('expected a signed integer');
}

export function workItems(source: string): cli.WIView[] {
  const items = replyFields(source).items ?? [];
  if (!Array.isArray(items)) throw new Error('expected work items');
  return items.map(item => decode(cli.WIView, encodeDocument(item)));
}

/** A top-level JSON object of raw (null when raw is not one): the `_ = json.Unmarshal(raw, &struct{...})` reads of single fields. */
export function objectOf(raw: Uint8Array | null | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text(raw));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A string field of a JSON object ("" when absent or not a string). */
export function stringField(o: Record<string, unknown> | null, key: string): string {
  const v = o?.[key];
  return typeof v === 'string' ? v : '';
}

/** Go closeName: the display name a pause/wrap answer carries (its slug), else the operator's spelling. */
export function closeName(raw: RawJSON, arg: string): string {
  return displayName(stringField(objectOf(raw), 'slug'), arg);
}

const ZERO_TIME_MS = Date.parse('0001-01-01T00:00:00Z');

/** A time.Time as written on the wire ("" or absent = the zero time), in epoch milliseconds. */
export function timeMs(v: string | Date | null | undefined): number {
  if (v === undefined || v === null || v === '') return ZERO_TIME_MS;
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

/** time.Time.IsZero of a wire time. */
export function isZeroTime(v: string | Date | null | undefined): boolean {
  return timeMs(v) === ZERO_TIME_MS;
}

/** time.Time.Format(time.RFC3339) of a wire time: the seconds, no fraction, "Z" for a zero offset (else ±hh:mm as written). */
export function formatRFC3339(v: string | Date | null | undefined): string {
  if (v === undefined || v === null || v === '') return '0001-01-01T00:00:00Z';
  const s = v instanceof Date ? v.toISOString() : v;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) return s;
  const zone = m[2] === 'Z' || m[2] === '+00:00' || m[2] === '-00:00' ? 'Z' : m[2]!;
  return m[1]! + zone;
}

/** sort.Strings: byte-wise (UTF-8) order. */
export function sortStrings(list: readonly string[]): string[] {
  return [...list].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}
