// types.ts — Go type descriptors for the yaml.v3 decoder port (polyforge#286
// dev.29 B1). Go's decoder walks reflect types; the TS port walks these.
//
// A descriptor (YType) says what a Go type is to decode.go: its kind, its
// reflect type string (`name`, used verbatim in error messages such as
// "cannot unmarshal !!str `x` into int" and "field x already set in type
// pkg.T"), and its parts. Build them with `y`:
//
//   const Lane = y.struct('workflow.laneFile', [
//     y.field('contract', y.int),                  // Contract int `yaml:"contract"`
//     y.field('steps', y.slice(Step)),             // Steps []Step
//     y.field('meta', y.map(y.any)),               // Meta map[string]interface{}
//     y.field('node', y.node),                     // Node yaml.Node
//     y.field('opt', y.ptr(y.string)),             // Opt *string
//     y.field('base', Base, { inline: true }),     // Base `yaml:",inline"`
//     y.field('rest', y.map(y.any), { inline: true, prop: 'extra' }),
//   ]);
//
// TS values: int*/uint* and time.Duration → bigint; float32/64 → number;
// bool; string; slice → T[] or null (nil); map[string]T → Map<string,T> or
// null; map[interface{}]T (y.anyMap) → GoAnyMap or null; ptr(T) → T or
// null; yaml.Node → Node; interface{} → GoValue (values.ts); struct → a
// plain object keyed by each field's `prop` (default: its yaml key), every
// field present with the Go zero value when not decoded. An inline struct
// field is a nested object under its prop (Go keeps it as a field too).
//
// Not modelled (yaml.v3 features the Go pf does not decode into): custom
// Unmarshaler / obsoleteUnmarshaler / encoding.TextUnmarshaler
// implementations (so time.Time targets), arrays, pointers to pointers,
// map keys other than string and interface{}, pointers to yaml.Node.

export type YKind =
  | 'int' | 'uint' | 'float' | 'bool' | 'string' | 'duration'
  | 'struct' | 'slice' | 'map' | 'ptr' | 'node' | 'any';

export interface YField {
  /** the yaml key (the tag name before the first comma) */
  readonly key: string;
  /** the TS property holding the field (default: key) */
  readonly prop: string;
  readonly type: YType;
  /** `,inline` */
  readonly inline: boolean;
}

export interface YType {
  readonly kind: YKind;
  /** reflect's Type.String() of the Go type */
  readonly name: string;
  /** int/uint: 8, 16, 32 or 64; float: 32 or 64 */
  readonly bits?: number;
  /** slice, map (the value type), ptr */
  readonly elem?: YType;
  /** map: the key type (a string kind or y.any) */
  readonly key?: YType;
  /** struct: its fields in Go declaration order (lazy, so types can refer to each other) */
  readonly fields?: () => readonly YField[];
}

function prim(kind: YKind, name: string, bits?: number): YType {
  return bits === undefined ? { kind, name } : { kind, name, bits };
}

const STRING = prim('string', 'string');
const ANY = prim('any', 'interface {}');

export const y = {
  int: prim('int', 'int', 64),
  int8: prim('int', 'int8', 8),
  int16: prim('int', 'int16', 16),
  int32: prim('int', 'int32', 32),
  int64: prim('int', 'int64', 64),
  uint: prim('uint', 'uint', 64),
  uint8: prim('uint', 'uint8', 8),
  uint16: prim('uint', 'uint16', 16),
  uint32: prim('uint', 'uint32', 32),
  uint64: prim('uint', 'uint64', 64),
  uintptr: prim('uint', 'uintptr', 64),
  float32: prim('float', 'float32', 32),
  float64: prim('float', 'float64', 64),
  bool: prim('bool', 'bool'),
  string: STRING,
  /** time.Duration (decoded from a duration string, never from a number) */
  duration: prim('duration', 'time.Duration', 64),
  /** interface{} */
  any: ANY,
  /** yaml.Node */
  node: prim('node', 'yaml.Node'),
  /** a named type with t's underlying type (`type Name T`) */
  named(t: YType, name: string): YType {
    if (t.kind === 'duration') return { ...t, kind: 'int', name };
    return { ...t, name };
  },
  slice(elem: YType, name?: string): YType {
    return { kind: 'slice', name: name ?? '[]' + elem.name, elem };
  },
  /** map[string]T */
  map(elem: YType, name?: string): YType {
    return { kind: 'map', name: name ?? 'map[string]' + elem.name, key: STRING, elem };
  },
  /** map[interface{}]T */
  anyMap(elem: YType, name?: string): YType {
    return { kind: 'map', name: name ?? 'map[interface {}]' + elem.name, key: ANY, elem };
  },
  ptr(elem: YType): YType {
    return { kind: 'ptr', name: '*' + elem.name, elem };
  },
  struct(name: string, fields: readonly YField[] | (() => readonly YField[])): YType {
    const f = typeof fields === 'function' ? fields : () => fields;
    return { kind: 'struct', name, fields: f };
  },
  field(key: string, type: YType, opts: { prop?: string; inline?: boolean } = {}): YField {
    return { key, prop: opts.prop ?? key, type, inline: opts.inline ?? false };
  },
};

/** map[string]interface{} — the decoder's default stringMapType. */
export const STRING_MAP_TYPE = y.map(ANY);
/** map[interface{}]interface{} — the decoder's default generalMapType. */
export const GENERAL_MAP_TYPE = y.anyMap(ANY);
/** []interface{} */
export const IFACE_SLICE_TYPE = y.slice(ANY);
