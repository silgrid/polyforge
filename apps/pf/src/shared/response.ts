import { cli, decode, encodeDocument, OrderedObject, parseOrdered } from '@polyforge/contract/host';
import type { RawJSON } from '@polyforge/execution';
import { displayName } from './wi.ts';

export function text(raw: Uint8Array | null | undefined): string {
  return raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';
}

/** The decoded value, or {} when the body does not decode (a mismatched body reads as empty). */
export function decodeLoose<T>(read: (source: string) => T, raw: Uint8Array | null | undefined): Partial<T> {
  try {
    const v = read(text(raw));
    return (v ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}

export function replyFields(source: string): Record<string, unknown> {
  const doc = parseOrdered(source);
  if (doc === null) return {};
  if (!(doc instanceof OrderedObject)) throw new Error('expected a JSON object');
  return Object.fromEntries(doc.entries.map(([key, value]) => [key.toLowerCase(), value]));
}

export function workItems(source: string): cli.WIView[] {
  const items = replyFields(source).items ?? [];
  if (!Array.isArray(items)) throw new Error('expected work items');
  return items.map(item => decode(cli.WIView, encodeDocument(item)));
}

/** null when raw is not a JSON object. */
export function objectOf(raw: Uint8Array | null | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text(raw));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** "" when absent or not a string. */
export function stringField(o: Record<string, unknown> | null, key: string): string {
  const v = o?.[key];
  return typeof v === 'string' ? v : '';
}

/** The slug a pause or wrap answer carries, else the operator's spelling. */
export function closeName(raw: RawJSON, arg: string): string {
  return displayName(stringField(objectOf(raw), 'slug'), arg);
}

const ZERO_TIME_MS = Date.parse('0001-01-01T00:00:00Z');

/** Epoch milliseconds; "" or absent = the zero time, year 1. */
export function timeMs(v: string | Date | null | undefined): number {
  if (v === undefined || v === null || v === '') return ZERO_TIME_MS;
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

export function isZeroTime(v: string | Date | null | undefined): boolean {
  return timeMs(v) === ZERO_TIME_MS;
}

/** Seconds, no fraction, "Z" for a zero offset (else ±hh:mm as written). */
export function formatRFC3339(v: string | Date | null | undefined): string {
  if (v === undefined || v === null || v === '') return '0001-01-01T00:00:00Z';
  const s = v instanceof Date ? v.toISOString() : v;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) return s;
  const zone = m[2] === 'Z' || m[2] === '+00:00' || m[2] === '-00:00' ? 'Z' : m[2]!;
  return m[1]! + zone;
}

/** By UTF-8 bytes. */
export function sortStrings(list: readonly string[]): string[] {
  return [...list].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}
