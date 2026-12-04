// values.ts — the TS shapes of the Go values yaml.v3 v3.0.1 decodes into
// interface{} (polyforge#286 dev.29 B1):
//
//   Go                              TS
//   nil                             null
//   bool                            boolean
//   string                          string (a non-UTF-8 Go string: each
//                                   invalid byte is U+FFFD, as Go's
//                                   utf8.DecodeRune reads it)
//   int                             bigint
//   uint64                          GoUint
//   float64                         number
//   time.Time                       GoTime (gotime.ts)
//   []interface{}                   GoValue[]
//   map[string]interface{}          Map<string, GoValue>
//   map[interface{}]interface{}     GoAnyMap (Go key equality)

import { goPanic } from './errors.ts';
import type { GoTime } from './gotime.ts';

/** A Go uint64 held in an interface{} (a value above MaxInt64 resolves to it). */
export class GoUint {
  readonly value: bigint;
  constructor(value: bigint) {
    this.value = value;
  }
}

export type GoValue =
  | null | boolean | string | bigint | number | GoUint | GoTime
  | GoValue[] | Map<string, GoValue> | GoAnyMap;

/**
 * map[interface{}]interface{}: keys compare as Go compares interface
 * values (dynamic type and value; NaN never equals itself; +0 == -0; a
 * time.Time in a fabricated zone only equals itself). Entries keep their
 * insertion order (Go's iteration order is random; nothing here relies on
 * it).
 */
export class GoAnyMap {
  readonly entries: Map<string, [GoValue, GoValue]> = new Map();
  get size(): number {
    return this.entries.size;
  }
  get(k: GoValue): GoValue | undefined {
    return this.entries.get(goKey(k))?.[1];
  }
  has(k: GoValue): boolean {
    return this.entries.has(goKey(k));
  }
  set(k: GoValue, v: GoValue): void {
    const key = goKey(k);
    const old = this.entries.get(key);
    if (old) {
      // Go's map assignment rewrites an equal interface key too (needkeyupdate: +0 / -0)
      old[0] = k;
      old[1] = v;
    } else {
      this.entries.set(key, [k, v]);
    }
  }
  delete(k: GoValue): void {
    this.entries.delete(goKey(k));
  }
  keys(): GoValue[] {
    return [...this.entries.values()].map((e) => e[0]);
  }
}

let nanSeq = 0;

/** Go's reflect type string of a decoded interface{} value. */
export function goTypeName(v: GoValue): string {
  if (v === null) return 'interface {}';
  switch (typeof v) {
    case 'boolean': return 'bool';
    case 'string': return 'string';
    case 'bigint': return 'int';
    case 'number': return 'float64';
  }
  if (v instanceof GoUint) return 'uint64';
  if (Array.isArray(v)) return '[]interface {}';
  if (v instanceof Map) return 'map[string]interface {}';
  if (v instanceof GoAnyMap) return 'map[interface {}]interface {}';
  return 'time.Time';
}

/**
 * The identity of a Go interface value used as a map key; panics as Go's
 * runtime does for an unhashable dynamic type (slice, map).
 */
export function goKey(v: GoValue): string {
  if (v === null) return 'n';
  switch (typeof v) {
    case 'boolean': return v ? 'b1' : 'b0';
    case 'string': return 's' + v;
    case 'bigint': return 'i' + v.toString();
    case 'number':
      if (Number.isNaN(v)) return 'NaN' + nanSeq++;
      return 'f' + (v === 0 ? '0' : String(v));
  }
  if (v instanceof GoUint) return 'u' + v.value.toString();
  if (Array.isArray(v) || v instanceof Map || v instanceof GoAnyMap) {
    goPanic('runtime error: hash of unhashable type ' + goTypeName(v));
  }
  return 't' + (v as GoTime).key();
}
