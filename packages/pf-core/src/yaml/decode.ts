// decode.ts — gopkg.in/yaml.v3 v3.0.1 decode.go in TS (polyforge#286
// dev.29 B1): the composer (decode.go's `parser`: events → yaml.Node tree,
// anchors, comment placement, parse errors) and the decoder (Node → a
// typed value over the descriptors of types.ts: duplicate keys, merge
// keys, aliases and the excessive-aliasing guard, the TypeError texts).
//
// Ported from decode.go: Copyright (c) 2011-2019 Canonical Ltd, Apache-2.0.
//
// Recursion: Go recurses freely (goroutine stacks grow); Node's stack does
// not hold a 10000-deep document. The recursive functions here are
// generators: a recursive call is `yield this.f(...)`, and run() drives
// them with an explicit stack, so depth costs heap, not native stack. Read
// `x = yield this.f(a)` as Go's `x = p.f(a)`.

import { yaml_parser_set_input, yaml_parser_initialize } from './apic.ts';
import { stdDecodeString } from './base64.ts';
import { parseDuration } from '../gostd/duration.ts';
import { failf, goPanic, idx } from './errors.ts';
import { goQuote } from '../gostd/text.ts';
import { GoTime } from './gotime.ts';
import {
  AliasNode, copyNode, DocumentNode, DoubleQuotedStyle, FlowStyle, FoldedStyle, indicatedString, isZeroNode,
  LiteralStyle, MappingNode, nodeShortTag, ScalarNode, SequenceNode, SingleQuotedStyle, TaggedStyle, zeroNode,
  type Node,
} from './node.ts';
import { yaml_parser_parse } from './parserc.ts';
import { binaryTag, mapTag, mergeTag, nullTag, resolve, seqTag, shortTag, strTag } from './resolve.ts';
import { formatFloatG } from '../gostd/strconv.ts';
import { GENERAL_MAP_TYPE, IFACE_SLICE_TYPE, STRING_MAP_TYPE, y, type YField, type YType } from './types.ts';
import { GoAnyMap, goKey, GoUint, type GoValue } from './values.ts';
import {
  eventString, goString, newEvent, yaml_ALIAS_EVENT, yaml_DOCUMENT_END_EVENT, yaml_DOCUMENT_START_EVENT,
  yaml_DOUBLE_QUOTED_SCALAR_STYLE, yaml_FLOW_MAPPING_STYLE, yaml_FLOW_SEQUENCE_STYLE, yaml_FOLDED_SCALAR_STYLE,
  yaml_LITERAL_SCALAR_STYLE, yaml_MAPPING_END_EVENT, yaml_MAPPING_START_EVENT, yaml_NO_ERROR, yaml_NO_EVENT,
  yaml_SCALAR_EVENT, yaml_SCANNER_ERROR, yaml_SEQUENCE_END_EVENT, yaml_SEQUENCE_START_EVENT, yaml_SINGLE_QUOTED_SCALAR_STYLE,
  yaml_STREAM_END_EVENT, yaml_STREAM_START_EVENT, yaml_TAIL_COMMENT_EVENT, type Bytes, type Event, type YamlParser,
} from './yamlh.ts';

// ---------------------------------------------------------------------------
// The trampoline.

/** A suspended call: a generator the driver runs to completion, sending its return value back. */
export type Call<T = unknown> = Generator<Call, T, unknown>;

/** Run a generator call tree to completion with an explicit stack. */
export function run<T>(g: Call<T>): T {
  const stack: Call[] = [g];
  let input: unknown = undefined;
  for (;;) {
    const top = stack[stack.length - 1]!;
    const r = top.next(input);
    if (r.done) {
      stack.pop();
      if (stack.length === 0) return r.value as T;
      input = r.value;
    } else {
      stack.push(r.value);
      input = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Parser, produces a node tree out of a libyaml event stream.

const mergeTagName = mergeTag;

/** decode.go's `parser` (newParser / newParserFromReader). */
export class Composer {
  parser: YamlParser;
  event: Event = newEvent();
  doc: Node | null = null;
  anchors: Map<string, Node> = new Map();
  doneInit = false;
  textless = false;

  /** newParser(b) when fromReader is false (empty input reads as "\n"), else newParserFromReader. */
  constructor(input: Uint8Array, fromReader: boolean) {
    this.parser = yaml_parser_initialize();
    if (!fromReader && input.length === 0) input = new Uint8Array([0x0a]);
    yaml_parser_set_input(this.parser, input);
  }

  /** init */
  init(): void {
    if (this.doneInit) return;
    this.anchors = new Map();
    this.expect(yaml_STREAM_START_EVENT);
    this.doneInit = true;
  }

  /** expect consumes an event from the event stream and checks that it's of the expected type. */
  expect(e: number): void {
    if (this.event.typ === yaml_NO_EVENT) {
      if (!yaml_parser_parse(this.parser, this.event)) this.fail();
    }
    if (this.event.typ === yaml_STREAM_END_EVENT) failf('attempted to go past the end of stream; corrupted value?');
    if (this.event.typ !== e) {
      this.parser.problem = `expected ${eventString(e)} event but got ${eventString(this.event.typ)}`;
      this.fail();
    }
    // yaml_event_delete
    this.event = newEvent();
    this.event.typ = yaml_NO_EVENT;
  }

  /** peek peeks at the next event in the event stream, puts the results into p.event and returns the event type. */
  peek(): number {
    if (this.event.typ !== yaml_NO_EVENT) return this.event.typ;
    // It's curious choice from the underlying API to generally return a
    // positive result on success, but on this case return true in an error
    // scenario. This was the source of bugs in the past (issue #666).
    if (!yaml_parser_parse(this.parser, this.event) || this.parser.error !== yaml_NO_ERROR) this.fail();
    return this.event.typ;
  }

  /** fail */
  fail(): never {
    let where = '';
    let line = 0;
    if (this.parser.context_mark.line !== 0) {
      line = this.parser.context_mark.line;
      // Scanner errors don't iterate line before returning error
      if (this.parser.error === yaml_SCANNER_ERROR) line++;
    } else if (this.parser.problem_mark.line !== 0) {
      line = this.parser.problem_mark.line;
      // Scanner errors don't iterate line before returning error
      if (this.parser.error === yaml_SCANNER_ERROR) line++;
    }
    if (line !== 0) where = 'line ' + line + ': ';
    let msg: string;
    if (this.parser.problem.length > 0) msg = this.parser.problem;
    else msg = 'unknown problem parsing YAML content';
    failf(where + msg);
  }

  /** anchor */
  anchor(n: Node, anchor: Bytes | null): void {
    if (anchor !== null) {
      n.anchor = goString(anchor);
      this.anchors.set(n.anchor, n);
    }
  }

  /** parse */
  *parse(): Call<Node | null> {
    this.init();
    switch (this.peek()) {
      case yaml_SCALAR_EVENT:
        return this.scalar();
      case yaml_ALIAS_EVENT:
        return this.alias();
      case yaml_MAPPING_START_EVENT:
        return (yield this.mapping()) as Node;
      case yaml_SEQUENCE_START_EVENT:
        return (yield this.sequence()) as Node;
      case yaml_DOCUMENT_START_EVENT:
        return (yield this.document()) as Node;
      case yaml_STREAM_END_EVENT:
        // Happens when attempting to decode an empty buffer.
        return null;
      case yaml_TAIL_COMMENT_EVENT:
        goPanic('internal error: unexpected tail comment event (please report)');
      default:
        goPanic('internal error: attempted to parse unknown event (please report): ' + eventString(this.event.typ));
    }
  }

  /** node */
  node(kind: number, defaultTag: string, tag: string, value: string): Node {
    let style = 0;
    if (tag !== '' && tag !== '!') {
      tag = shortTag(tag);
      style = TaggedStyle;
    } else if (defaultTag !== '') {
      tag = defaultTag;
    } else if (kind === ScalarNode) {
      [tag] = resolve('', value);
    }
    const n = zeroNode();
    n.kind = kind;
    n.tag = tag;
    n.value = value;
    n.style = style;
    if (!this.textless) {
      n.line = this.event.start_mark.line + 1;
      n.column = this.event.start_mark.column + 1;
      n.headComment = goString(this.event.head_comment);
      n.lineComment = goString(this.event.line_comment);
      n.footComment = goString(this.event.foot_comment);
    }
    return n;
  }

  /** parseChild */
  *parseChild(parent: Node): Call<Node | null> {
    const child = (yield this.parse()) as Node | null;
    parent.content.push(child as Node);
    return child;
  }

  /** document */
  *document(): Call<Node> {
    const n = this.node(DocumentNode, '', '', '');
    this.doc = n;
    this.expect(yaml_DOCUMENT_START_EVENT);
    yield this.parseChild(n);
    if (this.peek() === yaml_DOCUMENT_END_EVENT) n.footComment = goString(this.event.foot_comment);
    this.expect(yaml_DOCUMENT_END_EVENT);
    return n;
  }

  /** alias */
  alias(): Node {
    const n = this.node(AliasNode, '', '', goString(this.event.anchor));
    n.alias = this.anchors.get(n.value) ?? null;
    if (n.alias === null) failf(`unknown anchor '${n.value}' referenced`);
    this.expect(yaml_ALIAS_EVENT);
    return n;
  }

  /** scalar */
  scalar(): Node {
    const parsedStyle = this.event.style;
    let nodeStyle = 0;
    if ((parsedStyle & yaml_DOUBLE_QUOTED_SCALAR_STYLE) !== 0) nodeStyle = DoubleQuotedStyle;
    else if ((parsedStyle & yaml_SINGLE_QUOTED_SCALAR_STYLE) !== 0) nodeStyle = SingleQuotedStyle;
    else if ((parsedStyle & yaml_LITERAL_SCALAR_STYLE) !== 0) nodeStyle = LiteralStyle;
    else if ((parsedStyle & yaml_FOLDED_SCALAR_STYLE) !== 0) nodeStyle = FoldedStyle;
    const nodeValue = goString(this.event.value);
    const nodeTag = goString(this.event.tag);
    let defaultTag = '';
    if (nodeStyle === 0) {
      if (nodeValue === '<<') defaultTag = mergeTagName;
    } else {
      defaultTag = strTag;
    }
    const n = this.node(ScalarNode, defaultTag, nodeTag, nodeValue);
    n.style |= nodeStyle;
    this.anchor(n, this.event.anchor);
    this.expect(yaml_SCALAR_EVENT);
    return n;
  }

  /** sequence */
  *sequence(): Call<Node> {
    const n = this.node(SequenceNode, seqTag, goString(this.event.tag), '');
    if ((this.event.style & yaml_FLOW_SEQUENCE_STYLE) !== 0) n.style |= FlowStyle;
    this.anchor(n, this.event.anchor);
    this.expect(yaml_SEQUENCE_START_EVENT);
    while (this.peek() !== yaml_SEQUENCE_END_EVENT) yield this.parseChild(n);
    n.lineComment = goString(this.event.line_comment);
    n.footComment = goString(this.event.foot_comment);
    this.expect(yaml_SEQUENCE_END_EVENT);
    return n;
  }

  /** mapping */
  *mapping(): Call<Node> {
    const n = this.node(MappingNode, mapTag, goString(this.event.tag), '');
    let block = true;
    if ((this.event.style & yaml_FLOW_MAPPING_STYLE) !== 0) {
      block = false;
      n.style |= FlowStyle;
    }
    this.anchor(n, this.event.anchor);
    this.expect(yaml_MAPPING_START_EVENT);
    while (this.peek() !== yaml_MAPPING_END_EVENT) {
      const k = nonNil((yield this.parseChild(n)) as Node | null);
      if (block && k.footComment !== '') {
        // Must be a foot comment for the prior value when being dedented.
        if (n.content.length > 2) {
          n.content[n.content.length - 3]!.footComment = k.footComment;
          k.footComment = '';
        }
      }
      const v = nonNil((yield this.parseChild(n)) as Node | null);
      if (k.footComment === '' && v.footComment !== '') {
        k.footComment = v.footComment;
        v.footComment = '';
      }
      if (this.peek() === yaml_TAIL_COMMENT_EVENT) {
        if (k.footComment === '') k.footComment = goString(this.event.foot_comment);
        this.expect(yaml_TAIL_COMMENT_EVENT);
      }
    }
    n.lineComment = goString(this.event.line_comment);
    n.footComment = goString(this.event.foot_comment);
    if ((n.style & FlowStyle) === 0 && n.footComment !== '' && n.content.length > 1) {
      n.content[n.content.length - 2]!.footComment = n.footComment;
      n.footComment = '';
    }
    this.expect(yaml_MAPPING_END_EVENT);
    return n;
  }
}

function nonNil(n: Node | null): Node {
  if (n === null) goPanic('runtime error: invalid memory address or nil pointer dereference');
  return n;
}

// ---------------------------------------------------------------------------
// Decoder, unmarshals a node into a provided value.

/** A settable Go location (reflect.Value with CanSet): its type, read and write. */
export interface Slot {
  readonly t: YType;
  get(): unknown;
  set(v: unknown): void;
}

/** reflect.New(t).Elem(): a fresh location holding t's zero value (or v). */
export class Box implements Slot {
  readonly t: YType;
  v: unknown;
  constructor(t: YType, v?: unknown) {
    this.t = t;
    this.v = v === undefined ? zeroOf(t) : v;
  }
  get(): unknown {
    return this.v;
  }
  set(v: unknown): void {
    this.v = v;
  }
}

/** A struct field of a struct value (a plain object). */
function fieldSlot(obj: Record<string, unknown>, f: YField): Slot {
  return {
    t: f.type,
    get: () => obj[f.prop],
    set: (v) => {
      obj[f.prop] = v;
    },
  };
}

/** The pointee of a non-nil pointer location (ptr(T) shares its TS value with T). */
function derefSlot(out: Slot): Slot {
  return { t: out.t.elem!, get: () => out.get(), set: (v) => out.set(v) };
}

/** The Go zero value of t. */
export function zeroOf(t: YType): unknown {
  switch (t.kind) {
    case 'int':
    case 'uint':
    case 'duration':
      return 0n;
    case 'float':
      return 0;
    case 'bool':
      return false;
    case 'string':
      return '';
    case 'node':
      return zeroNode();
    case 'struct': {
      const o: Record<string, unknown> = {};
      for (const f of t.fields!()) o[f.prop] = zeroOf(f.type);
      return o;
    }
    default:
      return null;
  }
}

/** A new empty map of map type t (reflect.MakeMap). */
function makeMap(t: YType): Map<string, unknown> | GoAnyMap {
  return t.key!.kind === 'any' ? new GoAnyMap() : new Map<string, unknown>();
}

interface FieldInfo {
  key: string;
  num: number;
  id: number;
  inline: number[] | null;
}

interface StructInfo {
  fieldsMap: Map<string, FieldInfo>;
  fieldsList: FieldInfo[];
  inlineMap: number;
}

const structMap = new WeakMap<YType, StructInfo>();

/** getStructInfo (the error is returned as its message). */
function getStructInfo(st: YType): StructInfo | string {
  const cached = structMap.get(st);
  if (cached) return cached;
  const fields = st.fields!();
  const fieldsMap = new Map<string, FieldInfo>();
  const fieldsList: FieldInfo[] = [];
  let inlineMap = -1;
  for (let i = 0; i !== fields.length; i++) {
    const field = fields[i]!;
    const info: FieldInfo = { key: '', num: i, id: 0, inline: null };
    if (field.inline) {
      switch (field.type.kind) {
        case 'map':
          if (inlineMap >= 0) return 'multiple ,inline maps in struct ' + st.name;
          if (field.type.key!.name !== 'string' || field.type.key!.kind !== 'string') {
            return 'option ,inline needs a map with string keys in struct ' + st.name;
          }
          inlineMap = info.num;
          break;
        case 'struct':
        case 'ptr': {
          let ftype = field.type;
          while (ftype.kind === 'ptr') ftype = ftype.elem!;
          if (ftype.kind !== 'struct') return 'option ,inline may only be used on a struct or map field';
          const sinfo = getStructInfo(ftype);
          if (typeof sinfo === 'string') return sinfo;
          for (const f of sinfo.fieldsList) {
            if (fieldsMap.has(f.key)) return "duplicated key '" + f.key + "' in struct " + st.name;
            const finfo: FieldInfo = { ...f, inline: f.inline === null ? [i, f.num] : [i, ...f.inline], id: fieldsList.length };
            fieldsMap.set(finfo.key, finfo);
            fieldsList.push(finfo);
          }
          break;
        }
        default:
          return 'option ,inline may only be used on a struct or map field';
      }
      continue;
    }
    info.key = field.key;
    if (fieldsMap.has(info.key)) return "duplicated key '" + info.key + "' in struct " + st.name;
    info.id = fieldsList.length;
    fieldsList.push(info);
    fieldsMap.set(info.key, info);
  }
  const sinfo: StructInfo = { fieldsMap, fieldsList, inlineMap };
  structMap.set(st, sinfo);
  return sinfo;
}

// 400,000 decode operations is ~500kb of dense object declarations, or
// ~5kb of dense object declarations with 10000% alias expansion
const alias_ratio_range_low = 400000;
// 4,000,000 decode operations is ~5MB of dense object declarations, or
// ~4.5MB of dense object declarations with 10% alias expansion
const alias_ratio_range_high = 4000000;
// alias_ratio_range is the range over which we scale allowed alias ratios
const alias_ratio_range = alias_ratio_range_high - alias_ratio_range_low;

/** allowedAliasRatio */
function allowedAliasRatio(decodeCount: number): number {
  if (decodeCount <= alias_ratio_range_low) {
    // allow 99% to come from alias expansion for small-to-medium documents
    return 0.99;
  } else if (decodeCount >= alias_ratio_range_high) {
    // allow 10% to come from alias expansion for very large documents
    return 0.10;
  }
  // scale smoothly from 99% down to 10% over the range.
  // this maps to 396,000 - 400,000 allowed alias-driven decodes over the range.
  // 400,000 decode operations is ~100MB of allocations in worst-case scenarios (single-item maps).
  return 0.99 - 0.89 * ((decodeCount - alias_ratio_range_low) / alias_ratio_range);
}

const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);
const TWO63 = 9223372036854775808; // float64(math.MaxInt64) == 2^63
const TWO64 = 18446744073709551616; // float64(math.MaxUint64) == 2^64

/** reflect.Value.OverflowInt for an int of `bits` bits. */
function overflowInt(bits: number, x: bigint): boolean {
  const trunc = BigInt.asIntN(bits, x);
  return x !== trunc;
}

/** reflect.Value.OverflowUint */
function overflowUint(bits: number, x: bigint): boolean {
  return x !== BigInt.asUintN(bits, x);
}

/** int64(f) as Go compiles it for amd64 (CVTTSD2SQ: NaN or out of range gives MinInt64). */
function f64ToI64(f: number): bigint {
  if (Number.isNaN(f)) return MIN_INT64;
  const t = Math.trunc(f);
  if (t >= TWO63 || t < -TWO63) return MIN_INT64;
  return BigInt(t);
}

/** uint64(f) as Go compiles it for amd64. */
function f64ToU64(f: number): bigint {
  if (f < TWO63) return BigInt.asUintN(64, f64ToI64(f));
  return BigInt.asUintN(64, f64ToI64(f - TWO63)) | (1n << 63n);
}

/** Does `resolved`'s dynamic Go type equal t (reflect's out.Type() == resolvedv.Type())? */
function typeMatches(t: YType, v: GoValue): boolean {
  switch (typeof v) {
    case 'string': return t.kind === 'string' && t.name === 'string';
    case 'boolean': return t.kind === 'bool' && t.name === 'bool';
    case 'bigint': return t.kind === 'int' && t.name === 'int';
    case 'number': return t.kind === 'float' && t.name === 'float64';
  }
  if (v instanceof GoUint) return t.kind === 'uint' && t.name === 'uint64';
  return false;
}

/** decode.go's `decoder` (newDecoder). */
export class GoDecoder {
  doc: Node | null = null;
  aliases: Set<Node> = new Set();
  terrors: string[] = [];

  stringMapType: YType = STRING_MAP_TYPE;
  generalMapType: YType = GENERAL_MAP_TYPE;

  knownFields = false;
  uniqueKeys = true;
  decodeCount = 0;
  aliasCount = 0;
  aliasDepth = 0;

  /** map[interface{}]bool, keyed by goKey */
  mergedFields: Set<string> | null = null;

  /** terror */
  terror(n: Node, tag: string, out: Slot): void {
    if (n.tag !== '') tag = n.tag;
    let value = n.value;
    if (tag !== seqTag && tag !== mapTag) {
      const b = new TextEncoder().encode(value);
      if (b.length > 10) value = ' `' + goString(b.subarray(0, 7)) + '...`';
      else value = ' `' + value + '`';
    }
    this.terrors.push(`line ${n.line}: cannot unmarshal ${shortTag(tag)}${value} into ${out.t.name}`);
  }

  /**
   * prepare initializes and dereferences pointers (custom unmarshalers are
   * not modelled, so it never reports unmarshaled). If n holds a null value,
   * prepare returns before doing anything.
   */
  prepare(n: Node, out: Slot): Slot {
    if (nodeShortTag(n) === nullTag) return out;
    while (out.t.kind === 'ptr') {
      if (out.get() === null) out.set(zeroOf(out.t.elem!));
      out = derefSlot(out);
    }
    return out;
  }

  /** fieldByIndex (null is the invalid reflect.Value). */
  fieldByIndex(n: Node, v: Slot, index: number[]): Slot | null {
    if (nodeShortTag(n) === nullTag) return null;
    for (const num of index) {
      while (v.t.kind === 'ptr') {
        if (v.get() === null) v.set(zeroOf(v.t.elem!));
        v = derefSlot(v);
      }
      v = fieldSlot(v.get() as Record<string, unknown>, v.t.fields!()[num]!);
    }
    return v;
  }

  /** unmarshal */
  *unmarshal(n: Node, out: Slot | null): Call<boolean> {
    this.decodeCount++;
    if (this.aliasDepth > 0) this.aliasCount++;
    if (this.aliasCount > 100 && this.decodeCount > 1000 && this.aliasCount / this.decodeCount > allowedAliasRatio(this.decodeCount)) {
      failf('document contains excessive aliasing');
    }
    if (out === null) goPanic('reflect: call of reflect.Value.Type on zero Value');
    if (out.t.kind === 'node') {
      out.set(copyNode(n));
      return true;
    }
    switch (n.kind) {
      case DocumentNode:
        return (yield this.document(n, out)) as boolean;
      case AliasNode:
        return (yield this.alias(n, out)) as boolean;
    }
    out = this.prepare(n, out);
    let good = false;
    switch (n.kind) {
      case ScalarNode:
        good = this.scalar(n, out);
        break;
      case MappingNode:
        good = (yield this.mapping(n, out)) as boolean;
        break;
      case SequenceNode:
        good = (yield this.sequence(n, out)) as boolean;
        break;
      case 0:
        if (isZeroNode(n)) return this.null(out);
      // fallthrough
      default:
        failf(`cannot decode node with unknown kind ${n.kind}`);
    }
    return good;
  }

  /** document */
  *document(n: Node, out: Slot): Call<boolean> {
    if (n.content.length === 1) {
      this.doc = n;
      yield this.unmarshal(n.content[0]!, out);
      return true;
    }
    return false;
  }

  /** alias */
  *alias(n: Node, out: Slot): Call<boolean> {
    if (this.aliases.has(n)) {
      // TODO this could actually be allowed in some circumstances.
      failf(`anchor '${n.value}' value contains itself`);
    }
    this.aliases.add(n);
    this.aliasDepth++;
    const good = (yield this.unmarshal(nonNil(n.alias), out)) as boolean;
    this.aliasDepth--;
    this.aliases.delete(n);
    return good;
  }

  /** null */
  null(out: Slot): boolean {
    switch (out.t.kind) {
      case 'any':
      case 'ptr':
      case 'map':
      case 'slice':
        out.set(null);
        return true;
    }
    return false;
  }

  /** scalar */
  scalar(n: Node, out: Slot): boolean {
    let tag: string;
    let resolved: GoValue;
    if (indicatedString(n)) {
      tag = strTag;
      resolved = n.value;
    } else {
      [tag, resolved] = resolve(n.tag, n.value);
      if (tag === binaryTag) {
        const data = stdDecodeString(resolved as string);
        if (data === null) failf('!!binary value contains invalid base64 data');
        resolved = goString(data);
      }
    }
    if (resolved === null) return this.null(out);
    if (typeMatches(out.t, resolved)) {
      // We've resolved to exactly the type we want, so use that (a typed
      // uint64 slot holds the bigint itself, not interface{}'s GoUint).
      out.set(resolved instanceof GoUint ? resolved.value : resolved);
      return true;
    }
    switch (out.t.kind) {
      case 'string':
        if (tag === binaryTag) {
          out.set(resolved);
          return true;
        }
        out.set(n.value);
        return true;
      case 'any':
        out.set(resolved);
        return true;
      case 'int':
      case 'duration': {
        // This used to work in v2, but it's very unfriendly.
        const isDuration = out.t.kind === 'duration';
        const bits = out.t.bits ?? 64;
        if (typeof resolved === 'bigint') {
          if (!isDuration && !overflowInt(bits, resolved)) {
            out.set(resolved);
            return true;
          }
        } else if (resolved instanceof GoUint) {
          if (!isDuration && resolved.value <= MAX_INT64 && !overflowInt(bits, resolved.value)) {
            out.set(resolved.value);
            return true;
          }
        } else if (typeof resolved === 'number') {
          if (!isDuration && resolved <= TWO63 && !overflowInt(bits, f64ToI64(resolved))) {
            out.set(f64ToI64(resolved));
            return true;
          }
        } else if (typeof resolved === 'string') {
          if (isDuration) {
            const d = parseDuration(resolved);
            if (d !== null) {
              out.set(d);
              return true;
            }
          }
        }
        break;
      }
      case 'uint': {
        const bits = out.t.bits ?? 64;
        if (typeof resolved === 'bigint') {
          if (resolved >= 0n && !overflowUint(bits, resolved)) {
            out.set(resolved);
            return true;
          }
        } else if (resolved instanceof GoUint) {
          if (!overflowUint(bits, resolved.value)) {
            out.set(resolved.value);
            return true;
          }
        } else if (typeof resolved === 'number') {
          if (resolved <= TWO64 && !overflowUint(bits, f64ToU64(resolved))) {
            out.set(f64ToU64(resolved));
            return true;
          }
        }
        break;
      }
      case 'bool':
        if (typeof resolved === 'boolean') {
          out.set(resolved);
          return true;
        } else if (typeof resolved === 'string') {
          // This offers some compatibility with the 1.1 spec (https://yaml.org/type/bool.html).
          // It only works if explicitly attempting to unmarshal into a typed bool value.
          switch (resolved) {
            case 'y': case 'Y': case 'yes': case 'Yes': case 'YES': case 'on': case 'On': case 'ON':
              out.set(true);
              return true;
            case 'n': case 'N': case 'no': case 'No': case 'NO': case 'off': case 'Off': case 'OFF':
              out.set(false);
              return true;
          }
        }
        break;
      case 'float': {
        let f: number | null = null;
        if (typeof resolved === 'bigint') f = Number(resolved);
        else if (resolved instanceof GoUint) f = Number(resolved.value);
        else if (typeof resolved === 'number') f = resolved;
        if (f !== null) {
          out.set(out.t.bits === 32 ? Math.fround(f) : f);
          return true;
        }
        break;
      }
      case 'ptr':
        goPanic('yaml internal error: please report the issue');
    }
    this.terror(n, tag, out);
    return false;
  }

  /** sequence */
  *sequence(n: Node, out: Slot): Call<boolean> {
    const l = n.content.length;

    let iface: Slot | null = null;
    switch (out.t.kind) {
      case 'slice':
        out.set(Array.from({ length: l }, () => zeroOf(out.t.elem!)));
        break;
      case 'any':
        // No type hints. Will have to use a generic sequence.
        iface = out;
        out = new Box(IFACE_SLICE_TYPE, Array.from({ length: l }, () => null));
        break;
      default:
        this.terror(n, seqTag, out);
        return false;
    }
    const et = out.t.elem!;
    const arr = out.get() as unknown[];

    let j = 0;
    for (let i = 0; i < l; i++) {
      const e = new Box(et);
      if ((yield this.unmarshal(n.content[i]!, e)) as boolean) {
        arr[j] = e.v;
        j++;
      }
    }
    arr.length = j;
    if (iface !== null) iface.set(arr);
    return true;
  }

  /** mapping */
  *mapping(n: Node, out: Slot): Call<boolean> {
    const l = n.content.length;
    if (this.uniqueKeys) {
      const nerrs = this.terrors.length;
      for (let i = 0; i < l; i += 2) {
        const ni = n.content[i]!;
        for (let j = i + 2; j < l; j += 2) {
          const nj = n.content[j]!;
          if (ni.kind === nj.kind && ni.value === nj.value) {
            this.terrors.push(`line ${nj.line}: mapping key ${goQuote(nj.value)} already defined at line ${ni.line}`);
          }
        }
      }
      if (this.terrors.length > nerrs) return false;
    }
    switch (out.t.kind) {
      case 'struct':
        return (yield this.mappingStruct(n, out)) as boolean;
      case 'map':
        // okay
        break;
      case 'any': {
        const iface = out;
        if (isStringMap(n)) out = new Box(this.stringMapType, makeMap(this.stringMapType));
        else out = new Box(this.generalMapType, makeMap(this.generalMapType));
        iface.set(out.get());
        break;
      }
      default:
        this.terror(n, mapTag, out);
        return false;
    }

    const outt = out.t;
    const kt = outt.key!;
    const et = outt.elem!;

    const stringMapType = this.stringMapType;
    const generalMapType = this.generalMapType;
    if (et.kind === 'any') {
      if (kt.kind === 'string') this.stringMapType = outt;
      else if (kt.kind === 'any') this.generalMapType = outt;
    }

    const mergedFields = this.mergedFields;
    this.mergedFields = null;

    let mergeNode: Node | null = null;

    let mapIsNew = false;
    if (out.get() === null) {
      out.set(makeMap(outt));
      mapIsNew = true;
    }
    const m = out.get() as Map<string, unknown> | GoAnyMap;
    for (let i = 0; i < l; i += 2) {
      if (isMerge(n.content[i]!)) {
        mergeNode = idx(n.content, i + 1);
        continue;
      }
      const k = new Box(kt);
      if ((yield this.unmarshal(n.content[i]!, k)) as boolean) {
        if (mergedFields !== null) {
          const ki = goKey(k.v as GoValue);
          if (mergedFields.has(ki)) continue;
          mergedFields.add(ki);
        }
        const kv = k.v as GoValue;
        if (Array.isArray(kv) || kv instanceof Map || kv instanceof GoAnyMap) failf(`invalid map key: ${goSharpV(kv)}`);
        const e = new Box(et);
        const vn = idx(n.content, i + 1);
        if ((yield this.unmarshal(vn, e)) as boolean || nodeShortTag(vn) === nullTag && (mapIsNew || !mapHas(m, kv))) {
          mapSet(m, kv, e.v);
        }
      }
    }

    this.mergedFields = mergedFields;
    if (mergeNode !== null) yield this.merge(n, mergeNode, out);

    this.stringMapType = stringMapType;
    this.generalMapType = generalMapType;
    return true;
  }

  /** mappingStruct */
  *mappingStruct(n: Node, out: Slot): Call<boolean> {
    const sinfo = getStructInfo(out.t);
    if (typeof sinfo === 'string') goPanic(sinfo);
    const obj = out.get() as Record<string, unknown>;
    const fields = out.t.fields!();

    let inlineMap: Slot | null = null;
    let elemType: YType | null = null;
    if (sinfo.inlineMap !== -1) {
      inlineMap = fieldSlot(obj, fields[sinfo.inlineMap]!);
      elemType = inlineMap.t.elem!;
    }

    const mergedFields = this.mergedFields;
    this.mergedFields = null;
    let mergeNode: Node | null = null;
    let doneFields: boolean[] | null = null;
    if (this.uniqueKeys) doneFields = new Array<boolean>(sinfo.fieldsList.length).fill(false);
    const name = new Box(y.string, '');
    const l = n.content.length;
    for (let i = 0; i < l; i += 2) {
      const ni = n.content[i]!;
      if (isMerge(ni)) {
        mergeNode = idx(n.content, i + 1);
        continue;
      }
      if (!((yield this.unmarshal(ni, name)) as boolean)) continue;
      const sname = name.v as string;
      if (mergedFields !== null) {
        const key = goKey(sname);
        if (mergedFields.has(key)) continue;
        mergedFields.add(key);
      }
      const info = sinfo.fieldsMap.get(sname);
      if (info !== undefined) {
        if (doneFields !== null) {
          if (doneFields[info.id]) {
            this.terrors.push(`line ${ni.line}: field ${sname} already set in type ${out.t.name}`);
            continue;
          }
          doneFields[info.id] = true;
        }
        let field: Slot | null;
        if (info.inline === null) field = fieldSlot(obj, fields[info.num]!);
        else field = this.fieldByIndex(n, out, info.inline);
        yield this.unmarshal(idx(n.content, i + 1), field);
      } else if (inlineMap !== null) {
        if (inlineMap.get() === null) inlineMap.set(makeMap(inlineMap.t));
        const value = new Box(elemType!);
        yield this.unmarshal(idx(n.content, i + 1), value);
        mapSet(inlineMap.get() as Map<string, unknown>, sname, value.v);
      } else if (this.knownFields) {
        this.terrors.push(`line ${ni.line}: field ${sname} not found in type ${out.t.name}`);
      }
    }

    this.mergedFields = mergedFields;
    if (mergeNode !== null) yield this.merge(n, mergeNode, out);
    return true;
  }

  /** merge */
  *merge(parent: Node, merge: Node, out: Slot): Call<void> {
    const mergedFields = this.mergedFields;
    if (mergedFields === null) {
      this.mergedFields = new Set();
      for (let i = 0; i < parent.content.length; i += 2) {
        const k = new Box(y.any);
        if ((yield this.unmarshal(parent.content[i]!, k)) as boolean) this.mergedFields.add(goKey(k.v as GoValue));
      }
    }

    switch (merge.kind) {
      case MappingNode:
        yield this.unmarshal(merge, out);
        break;
      case AliasNode:
        if (merge.alias !== null && merge.alias.kind !== MappingNode) failWantMap();
        yield this.unmarshal(merge, out);
        break;
      case SequenceNode:
        for (let i = 0; i < merge.content.length; i++) {
          const ni = merge.content[i]!;
          if (ni.kind === AliasNode) {
            if (ni.alias !== null && ni.alias.kind !== MappingNode) failWantMap();
          } else if (ni.kind !== MappingNode) {
            failWantMap();
          }
          yield this.unmarshal(ni, out);
        }
        break;
      default:
        failWantMap();
    }

    this.mergedFields = mergedFields;
  }
}

/** failWantMap */
function failWantMap(): never {
  failf('map merge requires map or sequence of maps as the value');
}

/** isStringMap */
function isStringMap(n: Node): boolean {
  if (n.kind !== MappingNode) return false;
  const l = n.content.length;
  for (let i = 0; i < l; i += 2) {
    const st = nodeShortTag(n.content[i]!);
    if (st !== strTag && st !== mergeTag) return false;
  }
  return true;
}

/** isMerge */
function isMerge(n: Node): boolean {
  return n.kind === ScalarNode && n.value === '<<' && (n.tag === '' || n.tag === '!' || shortTag(n.tag) === mergeTag);
}

function mapHas(m: Map<string, unknown> | GoAnyMap, k: GoValue): boolean {
  if (m instanceof GoAnyMap) return m.has(k);
  return m.has(k as string);
}

function mapSet(m: Map<string, unknown> | GoAnyMap, k: GoValue, v: unknown): void {
  if (m instanceof GoAnyMap) m.set(k, v as GoValue);
  else m.set(k as string, v);
}

// ---------------------------------------------------------------------------
// fmt's %#v of a decoded interface{} value (for "invalid map key: %#v").

/**
 * The order fmt (internal/fmtsort) gives interface{} map keys of different
 * dynamic types: by the address of their type descriptors, which is what a
 * go1.26 binary showed (nil first). Known gap: another binary could differ.
 */
const TYPE_ORDER = ['nil', 'string', 'uint64', 'int', 'float64', 'bool', 'time'];

function typeRank(v: GoValue): number {
  if (v === null) return 0;
  switch (typeof v) {
    case 'string': return 1;
    case 'bigint': return 3;
    case 'number': return 4;
    case 'boolean': return 5;
  }
  if (v instanceof GoUint) return 2;
  if (v instanceof GoTime) return 6;
  return TYPE_ORDER.length;
}

function cmpBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** internal/fmtsort's compare for the key values a decoded map can hold. */
function fmtsortCompare(a: GoValue, b: GoValue): number {
  const ra = typeRank(a);
  const rb = typeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (typeof a === 'string') return cmpBytes(a, b as string);
  if (typeof a === 'bigint') return a < (b as bigint) ? -1 : a > (b as bigint) ? 1 : 0;
  if (a instanceof GoUint) return a.value < (b as GoUint).value ? -1 : a.value > (b as GoUint).value ? 1 : 0;
  if (typeof a === 'number') {
    const bn = b as number;
    if (a < bn) return -1;
    if (a > bn) return 1;
    if (a === bn) return 0;
    if (Number.isNaN(a) && !Number.isNaN(bn)) return -1;
    if (!Number.isNaN(a) && Number.isNaN(bn)) return 1;
    return 0;
  }
  if (typeof a === 'boolean') return a === b ? 0 : a ? 1 : -1;
  if (a instanceof GoTime) return cmpBytes(a.rfc3339Nano(), (b as GoTime).rfc3339Nano());
  return 0;
}

/** fmt.Sprintf("%#v", v) for a decoded interface{} value. */
export function goSharpV(v: GoValue, depth = 0): string {
  if (v === null) return depth === 0 ? '<nil>' : 'interface {}(nil)';
  switch (typeof v) {
    case 'string': return goQuote(v);
    case 'boolean': return v ? 'true' : 'false';
    case 'bigint': return v.toString();
    case 'number': return formatFloatG(v);
  }
  if (v instanceof GoUint) return '0x' + v.value.toString(16);
  if (v instanceof GoTime) return v.goString();
  if (Array.isArray(v)) return '[]interface {}{' + v.map((e) => goSharpV(e, depth + 1)).join(', ') + '}';
  if (v instanceof Map) {
    const keys = [...v.keys()].sort(cmpBytes);
    return 'map[string]interface {}{' + keys.map((k) => goQuote(k) + ':' + goSharpV(v.get(k)!, depth + 1)).join(', ') + '}';
  }
  const entries = [...v.entries.values()].sort((a, b) => fmtsortCompare(a[0], b[0]));
  return 'map[interface {}]interface {}{' + entries.map((e) => goSharpV(e[0], depth + 1) + ':' + goSharpV(e[1], depth + 1)).join(', ') + '}';
}
