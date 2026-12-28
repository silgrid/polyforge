// The descriptor of a JSON type: what its TS type cannot say when it runs (the field names in the order they are written,
// what is left out when empty, what holds bytes, a time or embedded JSON). An absent (undefined) field is its kind's zero
// value.

export type GoKind =
  | 'string' | 'bool' | 'int' | 'float'
  | 'ptr' | 'slice' | 'map' | 'bytes'
  | 'any' | 'raw' | 'time' | 'struct';

export interface GoField {
  readonly name: string;
  readonly type: GoType;
  readonly omitempty?: boolean;
}

/** `T`, the TS value type described, is a phantom: `marshal(api.WorkItem, v)` checks `v` against it. */
export interface GoType<T = unknown> {
  readonly kind: GoKind;
  /** ptr, slice, map */
  readonly elem?: GoType;
  /** struct */
  readonly name?: string;
  /** struct: lazy, as types refer to each other. */
  readonly fields?: () => readonly GoField[];
  readonly __t?: T;
}

/** Goes with its last caller: a plain object keeps its order too. */
export class OrderedObject {
  readonly entries: [string, unknown][];
  constructor(entries: [string, unknown][] = []) {
    this.entries = entries;
  }
  get(key: string): unknown {
    return this.entries.findLast(e => e[0] === key)?.[1];
  }
  toJSON(): unknown {
    return Object.fromEntries(this.entries);
  }
}

export const go = {
  string: { kind: 'string' } as GoType<string>,
  bool: { kind: 'bool' } as GoType<boolean>,
  int: { kind: 'int' } as GoType<number | bigint>,
  float64: { kind: 'float' } as GoType<number>,
  /** base64 in JSON; the value is its bytes, or that base64 text */
  bytes: { kind: 'bytes' } as GoType<Uint8Array | string | null>,
  /** any JSON value */
  any: { kind: 'any' } as GoType<unknown>,
  /** embedded JSON: a GoRawJSON, or any JSON value; written even when null, but not when undefined and omitted */
  raw: { kind: 'raw' } as GoType<unknown>,
  /** RFC 3339 */
  time: { kind: 'time' } as GoType<string>,
  /** nanoseconds */
  duration: { kind: 'int' } as GoType<number | bigint>,
  ptr<T>(elem: GoType<T>): GoType<T | null> {
    return { kind: 'ptr', elem };
  },
  slice<T>(elem: GoType<T>): GoType<T[] | null> {
    return { kind: 'slice', elem };
  },
  map<T>(elem: GoType<T>): GoType<Record<string, T> | null> {
    return { kind: 'map', elem };
  },
  struct<T>(name: string, fields: () => readonly GoField[]): GoType<T> {
    let cache: readonly GoField[] | undefined;
    return { kind: 'struct', name, fields: () => (cache ??= fields()) };
  },
  field(name: string, type: GoType<any>, omitempty?: 'omitempty'): GoField {
    return omitempty ? { name, type, omitempty: true } : { name, type };
  },
};
