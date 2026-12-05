// yaml-conformance.ts — the TS side of conformance/go/yamlvec's vectors
// (polyforge#286 dev.29 B1): for one input, what the port makes of it, in
// the exact JSON shape vectors_test.go writes (see its `record` type) —
// the Decoder sequence, Unmarshal into a Node, Node.Decode of each distinct
// scalar into int/bool/string/float64, and Unmarshal into
// struct{ Contract int }, map[string]interface{} and interface{} — plus
// the "typed" vectors' Go types as descriptors (typed_test.go), and the
// comparison both test/yaml-vectors.test.ts and test/yaml-fuzz.test.ts
// (the differential fuzz replay) use.

import { YAMLError, YAMLPanic } from '../src/yaml/errors.ts';
import { GoTime } from '../src/yaml/gotime.ts';
import { ScalarNode, type Node } from '../src/yaml/node.ts';
import { y, type YType } from '../src/yaml/types.ts';
import { GoAnyMap, GoUint, type GoValue } from '../src/yaml/values.ts';
import { Decoder, decodeNode, unmarshal, unmarshalNode } from '../src/yaml/yaml.ts';

export interface VectorRecord {
  dec: unknown[];
  un: unknown;
  sc: unknown[][];
  st: unknown;
  ms: unknown;
  if: unknown;
}

/** conformance/go/yamlvec's contractDoc */
export const contractDoc = y.struct('yamlvec.contractDoc', [y.field('contract', y.int)]);

/** encodeNode, iteratively (trees can be ~10000 deep). */
export function encodeNode(root: Node): unknown[] {
  const enc = (n: Node): unknown[] => [
    n.kind, n.style, n.tag, n.value, n.anchor, n.alias === null ? null : [n.alias.line, n.alias.column],
    n.headComment, n.lineComment, n.footComment, n.line, n.column, [],
  ];
  const out = enc(root);
  const stack: [Node, unknown[]][] = [[root, out]];
  while (stack.length > 0) {
    const [n, e] = stack.pop()!;
    const content = e[11] as unknown[];
    for (const c of n.content) {
      const ce = enc(c);
      content.push(ce);
      stack.push([c, ce]);
    }
  }
  return out;
}

const f64 = new DataView(new ArrayBuffer(8));

/** typed: a Go value with its dynamic type kept. */
export function typed(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'boolean': return { b: v };
    case 'bigint': return { i: v.toString() };
    case 'string': return { s: v };
    case 'number': {
      if (Number.isNaN(v)) return { f: 'NaN' };
      f64.setFloat64(0, v);
      return { f: f64.getBigUint64(0).toString(16).padStart(16, '0') };
    }
  }
  if (v instanceof GoUint) return { u: v.value.toString() };
  if (v instanceof GoTime) {
    const loc = v.loc === 'UTC' ? 'UTC' : v.loc === 'Local' ? 'Local' : 'Fixed:' + v.zoneName;
    return { t: v.rfc3339Nano(), loc };
  }
  if (Array.isArray(v)) return { a: v.map(typed) };
  if (v instanceof Map) {
    const keys = [...v.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return { m: keys.map((k) => [k, typed(v.get(k))]) };
  }
  if (v instanceof GoAnyMap) {
    return { M: [...v.entries.values()].map(([k, e]) => [typed(k as GoValue), typed(e)]) };
  }
  return { other: String(v) };
}

function result(f: () => unknown): unknown {
  try {
    return { v: typed(f()) };
  } catch (e) {
    return failure(e);
  }
}

function failure(e: unknown): unknown {
  if (e instanceof YAMLPanic) return { panic: e.message };
  if (e instanceof YAMLError) return { err: e.message };
  throw e;
}

function scalars(root: Node | null): unknown[][] {
  const out: unknown[][] = [];
  if (root === null) return out;
  const seen = new Set<string>();
  const stack: Node[] = [root];
  while (stack.length > 0 && out.length < 64) {
    const n = stack.pop()!;
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i]!);
    if (n.kind !== ScalarNode) continue;
    const k = JSON.stringify([n.tag, n.style, n.value]);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push([
      result(() => decodeNode(n, y.int)),
      result(() => decodeNode(n, y.bool)),
      result(() => decodeNode(n, y.string)),
      result(() => decodeNode(n, y.float64)),
    ]);
  }
  return out;
}

/** The record of one input (class, name and in left to the caller). */
export function vectorRecord(input: Uint8Array): VectorRecord {
  const dec: unknown[] = [];
  const d = new Decoder(input);
  for (let i = 0; i < 4; i++) {
    let stop = false;
    try {
      const n = d.decode();
      if (n === null) {
        dec.push('EOF');
        stop = true;
      } else {
        dec.push(encodeNode(n));
      }
    } catch (e) {
      dec.push(failure(e));
      stop = true;
    }
    if (stop) break;
  }

  let un: unknown;
  let root: Node | null = null;
  try {
    root = unmarshalNode(input);
    un = encodeNode(root);
  } catch (e) {
    un = failure(e);
  }

  return {
    dec,
    un,
    sc: scalars(root),
    st: result(() => (unmarshal(input, contractDoc) as { contract: bigint }).contract),
    ms: result(() => unmarshal(input, y.map(y.any))),
    if: result(() => unmarshal(input, y.any)),
  };
}

// ---------------------------------------------------------------------------
// Comparison with the Go side.

/** A record as vectors_test.go writes it. */
export interface GoRecord {
  class: string;
  name: string;
  in: string;
  dec: unknown[];
  un: unknown;
  sc: unknown[][];
  st: unknown;
  ms: unknown;
  if: unknown;
}

/** A typed vector as typed_test.go writes it. */
export interface TypedVec {
  type: string;
  in: string;
  known?: boolean;
  res: unknown;
}

/** JSON with object keys sorted (Go writes a map's keys sorted, a TS object keeps insertion order). */
function canonJSON(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonJSON).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonJSON(o[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

/** Re-sort the "M" encodings (map[interface{}]interface{}), whose order is each side's own. */
export function canonM(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonM);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o)) out[k] = canonM(o[k]);
    if (Array.isArray(out.M)) {
      out.M = (out.M as unknown[]).slice().sort((a, b) => {
        const ka = canonJSON(a);
        const kb = canonJSON(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }
    return out;
  }
  return v;
}

function short(v: unknown): string {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

/** The first path where a and b differ (iterative: node trees run ~10000 deep), or null. */
export function firstDiff(a: unknown, b: unknown): string | null {
  const stack: [unknown, unknown, string][] = [[a, b, '']];
  while (stack.length > 0) {
    const [x, y, path] = stack.pop()!;
    if (x === y) continue;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return `${path}: length ${x.length} != ${y.length}`;
      for (let i = x.length - 1; i >= 0; i--) stack.push([x[i], y[i], `${path}[${i}]`]);
      continue;
    }
    if (x !== null && y !== null && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      const kx = Object.keys(x).sort();
      const ky = Object.keys(y).sort();
      if (kx.join() !== ky.join()) return `${path}: keys ${kx.join()} != ${ky.join()}`;
      for (const k of kx) stack.push([(x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`]);
      continue;
    }
    return `${path}: ts ${short(x)} != go ${short(y)}`;
  }
  return null;
}

/** Compare a Go record with the port's: the first difference per field, or []. */
export function compareRecord(r: GoRecord): string[] {
  const got = vectorRecord(new Uint8Array(Buffer.from(r.in, 'base64'))) as unknown as Record<string, unknown>;
  const diffs: string[] = [];
  for (const k of ['dec', 'un', 'sc', 'st', 'ms', 'if'] as const) {
    const d = firstDiff(canonM(got[k]), canonM(r[k]));
    if (d !== null) diffs.push(`${k}${d}`);
  }
  return diffs;
}

// conformance/go/yamlvec/typed_test.go's types, field for field
const tInner = y.struct('yamlvec.tInner', [y.field('a', y.int), y.field('b', y.string)]);
const TBase = y.struct('yamlvec.TBase', [y.field('e1', y.string), y.field('e2', y.ptr(y.int))]);
const tAll = y.struct('yamlvec.tAll', [
  y.field('i', y.int), y.field('i8', y.int8), y.field('i32', y.int32),
  y.field('u', y.uint), y.field('u8', y.uint8), y.field('u64', y.uint64),
  y.field('f32', y.float32), y.field('f64', y.float64), y.field('b', y.bool), y.field('s', y.string),
  y.field('d', y.duration), y.field('p', y.ptr(y.string)), y.field('ps', y.ptr(tInner)),
  y.field('sl', y.slice(y.string)), y.field('sli', y.slice(y.int)), y.field('m', y.map(y.int)),
  y.field('ma', y.map(y.any)), y.field('mi', y.anyMap(y.any)), y.field('any', y.any), y.field('n', y.node),
  y.field('in', tInner), y.field('ins', y.slice(tInner)), y.field('TBase', TBase, { inline: true }),
]);
const tRest = y.struct('yamlvec.tRest', [y.field('name', y.string), y.field('Rest', y.map(y.any), { inline: true })]);
const TInner2 = y.struct('yamlvec.TInner2', [y.field('a', y.int)]);
const tInlinePtr = y.struct('yamlvec.tInlinePtr', [y.field('TInner2', y.ptr(TInner2), { inline: true }), y.field('x', y.int)]);

/** typed_test.go's Go types by the name its vectors carry. */
export const typedTypes: Readonly<Record<string, YType>> = {
  tAll, tRest, tInlinePtr,
  '[]int': y.slice(y.int), 'map[string]int': y.map(y.int), 'map[interface {}]interface {}': y.anyMap(y.any),
  string: y.string, int8: y.int8, uint8: y.uint8, float32: y.float32, '*int': y.ptr(y.int),
  'time.Duration': y.duration, 'yaml.Node': y.node, 'interface {}': y.any,
};

/** typed_test.go's rtyped: typed() driven by the static type. */
export function typedT(t: YType, v: unknown): unknown {
  switch (t.kind) {
    case 'node': return { node: encodeNode(v as Node) };
    case 'int': case 'duration': return { i: String(v) };
    case 'uint': return { u: String(v) };
    case 'float': return typed(v);
    case 'bool': return { b: v };
    case 'string': return { s: v };
    case 'any': return typed(v);
    case 'ptr': return v === null ? null : typedT(t.elem!, v);
    case 'struct': return { struct: t.fields!().map((f) => typedT(f.type, (v as Record<string, unknown>)[f.prop])) };
    case 'slice': return v === null ? null : { a: (v as unknown[]).map((e) => typedT(t.elem!, e)) };
    case 'map': {
      if (v === null) return null;
      if (v instanceof GoAnyMap) return { M: [...v.entries.values()].map(([k, e]) => [typed(k), typedT(t.elem!, e)]) };
      const m = v as Map<string, unknown>;
      const keys = [...m.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      return { m: keys.map((k) => [k, typedT(t.elem!, m.get(k))]) };
    }
  }
}

/**
 * Compare a typed vector with the port (input: the exact bytes when the
 * vector's JSON string cannot carry them, as for a fuzz input that is not
 * UTF-8): the difference, or null.
 */
export function compareTyped(tv: TypedVec, input?: Uint8Array): string | null {
  const t = typedTypes[tv.type];
  if (t === undefined) return `no descriptor for ${tv.type}`;
  const bytes = input ?? new TextEncoder().encode(tv.in);
  let got: unknown;
  try {
    if (tv.known) {
      const d = new Decoder(bytes);
      d.knownFields(true);
      const r = d.decodeValue(t);
      got = r === null ? 'EOF' : { v: typedT(t, r.value) };
    } else {
      got = { v: typedT(t, unmarshal(bytes, t)) };
    }
  } catch (e) {
    got = failure(e);
  }
  return firstDiff(canonM(got), canonM(tv.res));
}
