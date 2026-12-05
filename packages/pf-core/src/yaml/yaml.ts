// yaml.ts — the decoding entry points of gopkg.in/yaml.v3 v3.0.1 yaml.go in
// TS (polyforge#286 dev.29 B1; the documents come from compose.ts since
// dev.30 COMPAT): Unmarshal, Decoder (NewDecoder over a bytes.Reader,
// KnownFields, Decode) and Node.Decode.
//
// Ported from yaml.go: Copyright (c) 2011-2019 Canonical Ltd, Apache-2.0.
//
// Errors: a YAMLError (or its YAMLTypeError subclass) is the error Go
// returns, message for message; a YAMLPanic is a Go runtime panic yaml.v3
// does not recover.

import { composeAll, type Composed } from './compose.ts';
import { Box, GoDecoder, run } from './decode.ts';
import { YAMLError, YAMLTypeError } from './errors.ts';
import { zeroNode, type Node } from './node.ts';
import { y, type YType } from './types.ts';

export interface DecodeOptions {
  /** the value already in the Go variable (default: its zero value); decoding writes into it */
  into?: unknown;
}

function typeError(errors: string[], value: unknown): YAMLTypeError {
  const e = new YAMLTypeError(errors);
  e.value = value;
  return e;
}

/**
 * yaml.Unmarshal(in, &v) with v of the Go type t: the decoded value, or a
 * thrown YAMLError (a YAMLTypeError carries the partial value).
 */
export function unmarshal<T = unknown>(input: Uint8Array, t: YType, opts: DecodeOptions = {}): T {
  const d = new GoDecoder();
  // the first document only, as Unmarshal reads it (a defect after it is never reached)
  const first = composeAll(input)[0];
  if (first?.error) throw first.error;
  const node = first?.node ?? null;
  const out = new Box(t, opts.into);
  if (node !== null) run(d.unmarshal(node, out));
  if (d.terrors.length > 0) throw typeError(d.terrors, out.v);
  return out.v as T;
}

/** yaml.Unmarshal(in, &node): the document node; empty input gives the zero Node. */
export function unmarshalNode(input: Uint8Array): Node {
  return unmarshal<Node>(input, y.node, { into: zeroNode() });
}

/** n.Decode(&v) with v of the Go type t. */
export function decodeNode<T = unknown>(n: Node, t: YType, opts: DecodeOptions = {}): T {
  const d = new GoDecoder();
  const out = new Box(t, opts.into);
  run(d.unmarshal(n, out));
  if (d.terrors.length > 0) throw typeError(d.terrors, out.v);
  return out.v as T;
}

function orNull<T>(f: () => T): T | null {
  try {
    return f();
  } catch (e) {
    if (e instanceof YAMLError) return null;
    throw e;
  }
}

/** n.Decode(&v) with v of Go type int (64-bit); null when Decode errs. */
export function decodeInt(n: Node): bigint | null {
  return orNull(() => decodeNode<bigint>(n, y.int));
}

/** n.Decode(&v) with v of Go type bool; null when Decode errs. */
export function decodeBool(n: Node): boolean | null {
  return orNull(() => decodeNode<boolean>(n, y.bool));
}

/** n.Decode(&v) with v of Go type string; null when Decode errs. */
export function decodeString(n: Node): string | null {
  return orNull(() => decodeNode<string>(n, y.string));
}

/** n.Decode(&v) with v of Go type float64; null when Decode errs. */
export function decodeFloat(n: Node): number | null {
  return orNull(() => decodeNode<number>(n, y.float64));
}

/** yaml.NewDecoder(bytes.NewReader(input)). */
export class Decoder {
  private readonly input: Uint8Array;
  private docs: Composed[] | null = null;
  private next = 0;
  private known = false;

  constructor(input: Uint8Array) {
    this.input = input;
  }

  /** The next document node; null = io.EOF; the defect after the previous document, or this one's, throws. */
  private read(): Node | null {
    this.docs ??= composeAll(this.input);
    const prev = this.docs[this.next - 1];
    if (prev?.after) throw prev.after;
    const c = this.docs[this.next];
    if (c === undefined) return null;
    this.next++;
    if (c.error) throw c.error;
    return c.node;
  }

  /** KnownFields */
  knownFields(enable: boolean): void {
    this.known = enable;
  }

  /** Decode(&node yaml.Node): the next document node; null = io.EOF; throws YAMLError. */
  decode(): Node | null {
    const r = this.decodeValue<Node>(y.node, { into: zeroNode() });
    return r === null ? null : r.value;
  }

  /** Decode(&v) with v of the Go type t: { value }, or null for io.EOF; throws YAMLError. */
  decodeValue<T = unknown>(t: YType, opts: DecodeOptions = {}): { value: T } | null {
    const d = new GoDecoder();
    d.knownFields = this.known;
    const node = this.read();
    if (node === null) return null;
    const out = new Box(t, opts.into);
    run(d.unmarshal(node, out));
    if (d.terrors.length > 0) throw typeError(d.terrors, out.v);
    return { value: out.v as T };
  }
}
