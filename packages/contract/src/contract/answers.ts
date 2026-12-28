// Reads a pf op's answer, as the cli views it.

import { wrongKind } from './gojson.ts';
import { OrderedObject } from './gotype.ts';

/** The document's own fields; a null document has none. */
function fields(value: unknown, name: string): Record<string, unknown> {
  const doc = value instanceof OrderedObject ? value.toJSON() : value;
  if (doc === null) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) throw wrongKind(name, 'an object', doc);
  return doc as Record<string, unknown>;
}

/** The string fields among `keys`; a null one is left out. */
export function answerStrings<K extends string>(value: unknown, keys: readonly K[], name: string, _nullable?: K) {
  const out: Partial<Record<K, string>> = {};
  const from = fields(value, name);
  for (const k of keys) {
    const v = from[k] ?? undefined;
    if (v === undefined) continue;
    if (typeof v !== 'string') throw wrongKind(k, 'a string', v);
    out[k] = v;
  }
  return out;
}

export function pageItems<T>(page: unknown, name: string, read: (row: unknown) => T): T[] {
  const items = fields(page, name).items ?? [];
  if (!Array.isArray(items)) throw wrongKind('items', 'a list', items);
  return items.map(read);
}
