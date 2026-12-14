// answers.ts — the decode of a pf op's answer: the ordered members the Go-style
// JSON keeps (gojson's OrderedObject) read as the cli views pf answers (one
// copy, polyforge#286 dev.29 CDEDUP; the ops that answer them: workitem's file
// and queue verbs, memory's recall and remember).

import { parseOrdered } from './gojson.ts';
import { OrderedObject } from './gotype.ts';

function invalid(value: unknown, kind: string): never {
  const actual = Array.isArray(value) ? 'array' : typeof value === 'bigint' ? 'number' : typeof value;
  throw new Error(`json: cannot unmarshal ${actual} into Go value of kind ${kind}`);
}

// Match names in wire order; null leaves an earlier string intact except for nullable fields.
export function answerStrings<K extends string>(value: unknown, keys: readonly K[], name: string, nullable?: K) {
  const out: Partial<Record<K, string>> = {};
  if (value === null) return out;
  if (!(value instanceof OrderedObject)) invalid(value, `struct (cli.${name})`);
  for (const [key, v] of value.entries) {
    const k = keys.find(k => k === key.toUpperCase().toLowerCase());
    if (!k) continue;
    if (v === null) {
      if (k === nullable) delete out[k];
    } else if (typeof v === 'string') out[k] = v;
    else invalid(v, 'string');
  }
  return out;
}

export function pageItems<T>(page: unknown, name: string, read: (row: unknown) => T): T[] {
  if (page === null) return [];
  if (!(page instanceof OrderedObject)) invalid(page, `struct (cli.${name})`);
  let rows: T[] = [];
  for (const [k, value] of page.entries) {
    if (k.toUpperCase().toLowerCase() !== 'items') continue;
    if (value === null) rows = [];
    else if (Array.isArray(value)) rows = value.map(read);
    else invalid(value, 'slice');
  }
  return rows;
}

export function analysisAnswer(text: string, action: 'redo' | 'enqueue') {
  const doc = parseOrdered(text);
  return answerStrings(doc, ['state', 'task_id', 'detail', action === 'redo' ? 'request_id' : 'outcome'], `${action}Answer`);
}
