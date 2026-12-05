// gotype.ts — descriptors of Go types, as encoding/json sees them
// (polyforge#286 dev.29 A0). The Go-style encoder (gojson.ts) needs what a
// TS value cannot say on its own: a struct's field order, which fields are
// omitempty/omitzero/`,string`, and whether a slot is a pointer, a slice, a
// map, a time.Time, a json.RawMessage or an interface. The generated
// contract types (gen/*.ts) come with one descriptor per Go struct; a lane
// porting a Go type the schemas do not cover writes its descriptor with the
// same `go` constructors.
//
// A struct's TS value is a plain object keyed by the JSON field names; an
// absent (undefined) field is the Go zero value of its kind.

export type GoKind =
  | 'string' | 'bool' | 'int' | 'uint' | 'float'
  | 'ptr' | 'slice' | 'array' | 'map' | 'bytes'
  | 'any' | 'raw' | 'time' | 'duration' | 'struct';

/** One encoded struct field, in encoding order (embedded fields flattened). */
export interface GoField {
  readonly name: string;
  readonly type: GoType;
  readonly omitempty?: boolean;
  readonly omitzero?: boolean;
  /** the `,string` option on a scalar: the value is written as a JSON string */
  readonly string?: boolean;
}

/**
 * A Go type. `T` is the TS value type the descriptor encodes (a phantom:
 * `marshal(api.WorkItem, v)` checks `v` against the generated interface).
 */
export interface GoType<T = unknown> {
  readonly kind: GoKind;
  /** ptr, slice, array, map: the element type */
  readonly elem?: GoType;
  /** array: its fixed length */
  readonly len?: number;
  /** float: 32 or 64 */
  readonly bits?: 32 | 64;
  /** struct: the Go type name (package.Type), for error messages */
  readonly name?: string;
  /** struct: the fields, lazily (types refer to each other) */
  readonly fields?: () => readonly GoField[];
  readonly __t?: T;
}

/** Field options: any of 'omitempty', 'omitzero', 'string'. */
export type GoFieldOption = 'omitempty' | 'omitzero' | 'string';

/**
 * A JSON text kept as written, like json.RawMessage: encoded compacted (and
 * HTML-escaped when the encoder escapes HTML), never re-ordered.
 */
export class GoRawJSON {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

/**
 * A JSON object whose keys keep their order — what a Go struct (or any
 * producer) wrote. An untyped plain object is a Go map and is encoded with
 * sorted keys; an OrderedObject is encoded entry by entry, as is.
 */
export class OrderedObject {
  readonly entries: [string, unknown][];
  constructor(entries: [string, unknown][] = []) {
    this.entries = entries;
  }
  get(key: string): unknown {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e[0] === key) return e[1];
    }
    return undefined;
  }
  keys(): string[] {
    return this.entries.map((e) => e[0]);
  }
}

/**
 * A value with its Go type, for an interface (`any`) slot that held a
 * typed Go value (a struct keeps its field order, a time its format).
 */
export class GoTyped<T = unknown> {
  readonly type: GoType<T>;
  readonly value: T;
  constructor(type: GoType<T>, value: T) {
    this.type = type;
    this.value = value;
  }
}

/** The constructors of Go type descriptors. */
export const go = {
  string: { kind: 'string' } as GoType<string>,
  bool: { kind: 'bool' } as GoType<boolean>,
  int: { kind: 'int' } as GoType<number | bigint>,
  uint: { kind: 'uint' } as GoType<number | bigint>,
  float64: { kind: 'float', bits: 64 } as GoType<number>,
  float32: { kind: 'float', bits: 32 } as GoType<number>,
  /** []byte: base64 text; the value is a Uint8Array, or its base64 text as decoded */
  bytes: { kind: 'bytes' } as GoType<Uint8Array | string | null>,
  /** interface{}: any JSON value (see gojson.ts for how a JS value encodes) */
  any: { kind: 'any' } as GoType<unknown>,
  /** json.RawMessage: a GoRawJSON, or any JSON value; undefined = nil */
  raw: { kind: 'raw' } as GoType<unknown>,
  /** time.Time: RFC 3339 with nanoseconds (an RFC 3339 string, normalized, or a Date) */
  time: { kind: 'time' } as GoType<string | Date>,
  /** time.Duration: integer nanoseconds */
  duration: { kind: 'duration' } as GoType<number | bigint>,
  ptr<T>(elem: GoType<T>): GoType<T | null> {
    return { kind: 'ptr', elem };
  },
  slice<T>(elem: GoType<T>): GoType<T[] | null> {
    return { kind: 'slice', elem };
  },
  array<T>(elem: GoType<T>, len: number): GoType<T[]> {
    return { kind: 'array', elem, len };
  },
  /** map[K]V: a plain object or a Map, encoded with sorted keys; null = nil */
  map<T>(elem: GoType<T>): GoType<Record<string, T> | ReadonlyMap<string | number, T> | null> {
    return { kind: 'map', elem };
  },
  struct<T>(name: string, fields: () => readonly GoField[]): GoType<T> {
    let cache: readonly GoField[] | undefined;
    return { kind: 'struct', name, fields: () => (cache ??= fields()) };
  },
  field(name: string, type: GoType<any>, ...opts: GoFieldOption[]): GoField {
    const f: { -readonly [K in keyof GoField]: GoField[K] } = { name, type };
    for (const o of opts) {
      if (o === 'omitempty') f.omitempty = true;
      else if (o === 'omitzero') f.omitzero = true;
      else f.string = true;
    }
    return f;
  },
};
