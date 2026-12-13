// yamledit.ts — the byte-preserving `.polyforge.yaml` step editor in TS
// (polyforge#286 dev.29 B2): the pure half of Go's
// internal/polyforge/cli/config_yaml_edit.go — the step-key grammar
// (parseStepKey / isWorkspaceKey), the value renderers (stepLeafValue,
// stepValue, quotedList, parseModelList) and the line editor
// (lineIndent … editStepsYAML). The verb half (target resolution, daemon
// gate, flock, validation, the atomic write) is the CLI's.
//
// A step write touches only the addressed line inside the `steps:` block,
// creating a missing section, project or step entry in block style and
// expanding a flow-style entry once; every other byte survives. Texts are
// Go strings in the text.ts form (an invalid UTF-8 byte is the lone
// surrogate U+DC00+byte), so a file holding bad bytes is edited, not
// mangled.
//
// Expanding a flow entry renders each value with yaml.Marshal of a
// flow-styled yaml.Node; kernel's YAML decoder has no emitter, so the slice
// of gopkg.in/yaml.v3 v3.0.1 encode.go (encoder.node) and emitterc.go that
// such a Marshal reaches is ported below (the flow states, scalar analysis
// and writers, tags, anchors, comments). The block-collection states are
// left out: the root of every Marshal here is flow-styled or a scalar, so
// they are unreachable. conformance/tables/b2-yamledit-vectors.json (Go's
// answers) is the proof; test/config-yamledit.test.ts replays it.
//
// The emitter port follows emitterc.go: Copyright (c) 2011-2019 Canonical
// Ltd, Copyright (c) 2006-2010 Kirill Simonov, MIT license.

import { paramValueProblem } from '../service/param.ts';
import {
  AliasNode, DocumentNode, DoubleQuotedStyle, FlowStyle, FoldedStyle, LiteralStyle, MappingNode, ScalarNode,
  SequenceNode, SingleQuotedStyle, TaggedStyle, YAMLError, isZeroNode, unmarshal, unmarshalNode, y, type Node,
  longTag, mapTag, resolve, seqTag, shortTag, strTag, YAMLPanic, yamlAt as at, is_alpha, is_blank, is_blankz,
  is_bom, is_break, is_space, width, yaml_ALIAS_EVENT, yaml_DOCUMENT_END_EVENT, yaml_DOCUMENT_START_EVENT,
  yaml_DOUBLE_QUOTED_SCALAR_STYLE, yaml_FLOW_MAPPING_STYLE, yaml_FLOW_SEQUENCE_STYLE, yaml_BLOCK_MAPPING_STYLE,
  yaml_BLOCK_SEQUENCE_STYLE, yaml_FOLDED_SCALAR_STYLE, yaml_LITERAL_SCALAR_STYLE, yaml_MAPPING_END_EVENT,
  yaml_MAPPING_START_EVENT, yaml_PLAIN_SCALAR_STYLE, yaml_SCALAR_EVENT, yaml_SEQUENCE_END_EVENT,
  yaml_SEQUENCE_START_EVENT, yaml_SINGLE_QUOTED_SCALAR_STYLE, yaml_STREAM_END_EVENT, yaml_STREAM_START_EVENT,
  yaml_ANY_SCALAR_STYLE, eventString,
} from '@polyforge/kernel';
import { byteText as decodeGoString, diagnosticString as goQuote } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import { ByHuman } from './wsyaml.ts';

// ---------------------------------------------------------------------------
// The step-key grammar.

/** The step entry's leaves a write addresses. */
export const StepLeafModels = 'models';
export const StepLeafSkip = 'skip';
export const StepLeafBy = 'by';
export const StepLeafParams = 'params';

/**
 * stepKey: one addressed step key, steps.<project>.<step>.<leaf>, the leaf
 * `models`, `skip` or `by` (the zero leaf '' is `models`), or
 * steps.<project>.<step>.params.<param>, the leaf `params` naming param.
 */
export interface StepKey {
  project: string;
  step: string;
  leaf: string;
  param: string;
}

/** stepKey.leafName: the addressed leaf's yaml key. */
export function leafName(k: StepKey): string {
  return k.leaf === '' ? StepLeafModels : k.leaf;
}

/** parseStepKey: the step key key addresses, or null (Go's ok=false). */
export function parseStepKey(key: string): StepKey | null {
  const parts = key.split('.');
  if (parts[0] !== 'steps') return null;
  if (parts.some((p) => p === '')) return null;
  if (parts.length === 4 && (parts[3] === StepLeafModels || parts[3] === StepLeafSkip || parts[3] === StepLeafBy)) {
    return { project: parts[1]!, step: parts[2]!, leaf: parts[3]!, param: '' };
  }
  if (parts.length === 5 && parts[3] === StepLeafParams) {
    return { project: parts[1]!, step: parts[2]!, leaf: StepLeafParams, param: parts[4]! };
  }
  return null;
}

/** isWorkspaceKey: whether key is written to the workspace `.polyforge.yaml` (a step key) rather than cli.toml. */
export function isWorkspaceKey(key: string): boolean {
  return parseStepKey(key) !== null || key.startsWith('steps.');
}

// ---------------------------------------------------------------------------
// The value renderers. A refusal is thrown as an Error whose message is
// Go's error text.

/**
 * stepLeafValue renders the yaml text of the value of the step key named
 * key: a skip is the literal true or false, a by is the mode name the
 * loader takes (the one `human`), a param value the quoted string (one
 * line, within the bound: workflow.ParamValueProblem), a models list is
 * stepValue's.
 */
export function stepLeafValue(key: string, leaf: string, raw: string): string {
  if (leaf === StepLeafParams) {
    const why = paramValueProblem(raw);
    if (why !== '') throw new Error(`config set ${key}: ${why}`);
    return goQuote(raw);
  }
  if (leaf === StepLeafBy) {
    const v = trimSpace(raw);
    if (v === ByHuman) return v;
    throw new Error(`config set ${key}: by takes \`${ByHuman}\`, not ${goQuote(raw)} (the one takeover mode this release knows)`);
  }
  if (leaf !== StepLeafSkip) return stepValue(raw);
  const v = trimSpace(raw);
  if (v === 'true' || v === 'false') return v;
  throw new Error(`config set ${key}: skip takes true or false, not ${goQuote(raw)}`);
}

/**
 * stepValue renders the yaml text of one step-key value: a models list
 * (a JSON/flow list or a comma list) as a quoted flow list.
 */
export function stepValue(raw: string): string {
  return quotedList(parseModelList(raw));
}

/** quotedList: `["a", "b"]`, each item strconv.Quote'd. */
export function quotedList(items: readonly string[]): string {
  return '[' + items.map(goQuote).join(', ') + ']';
}

/**
 * parseModelList: a `[`-led value is a YAML flow list of strings (yaml.v3
 * Unmarshal into []string, its refusal text verbatim after "models list: "),
 * any other a comma list (blank items dropped).
 */
export function parseModelList(input: string): string[] {
  const raw = trimSpace(input);
  if (raw.startsWith('[')) {
    // Buffer.from would silently replace an invalid input byte with a valid character.
    if (/[\udc80-\udcff]/u.test(raw)) throw new Error('models list: yaml: invalid leading UTF-8 octet');
    try {
      return unmarshal<string[]>(Buffer.from(raw), y.slice(y.string));
    } catch (e) {
      if (e instanceof YAMLError) throw new Error(`models list: ${e.message}`);
      throw e;
    }
  }
  if (raw === '') return [];
  const out: string[] = [];
  for (let p of raw.split(',')) {
    if ((p = trimSpace(p)) !== '') out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The steps block editor: line edits over an indentation walk. A "node" is
// a key line; its block is every following line indented deeper (blank and
// comment lines inside it included, trailing ones excluded).

function lineIndent(line: string): number {
  let n = 0;
  while (n < line.length && line.charCodeAt(n) === 0x20) n++;
  return n;
}

function isContentLine(line: string): boolean {
  const t = trimSpace(line);
  return t !== '' && !t.startsWith('#');
}

/** nodeEnd: the end (exclusive) of the block of the key line at i (i = -1 is the document root, whose block is every line). */
function nodeEnd(lines: readonly string[], i: number): number {
  if (i < 0) return lines.length;
  const ind = lineIndent(lines[i]!);
  let last = i;
  for (let j = i + 1; j < lines.length; j++) {
    if (!isContentLine(lines[j]!)) continue;
    if (lineIndent(lines[j]!) <= ind) break;
    last = j;
  }
  return last + 1;
}

/** childIndent: the indent of the block's direct children (the first content line's), or the parent's indent + 2 when it has none. */
function childIndent(lines: readonly string[], i: number): number {
  const end = nodeEnd(lines, i);
  for (let j = i + 1; j < end; j++) {
    if (isContentLine(lines[j]!)) return lineIndent(lines[j]!);
  }
  if (i < 0) return 0;
  return lineIndent(lines[i]!) + 2;
}

/** findChild: the line of the direct child key of the node at i, or -1. */
function findChild(lines: readonly string[], i: number, key: string): number {
  const ind = childIndent(lines, i);
  const end = nodeEnd(lines, i);
  for (let j = i + 1; j < end; j++) {
    if (!isContentLine(lines[j]!) || lineIndent(lines[j]!) !== ind) continue;
    const kv = splitKeyLine(lines[j]!);
    if (kv !== null && kv.key === key) return j;
  }
  return -1;
}

/** strings.Trim(s, cutset) for an ASCII cutset. */
function trimASCII(s: string, cutset: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && cutset.includes(s[a]!)) a++;
  while (b > a && cutset.includes(s[b - 1]!)) b--;
  return s.slice(a, b);
}

/** splitKeyLine splits `<indent>key: value  # comment` into the key and the inline value (comment stripped); null = Go's ok=false. */
function splitKeyLine(line: string): { key: string; value: string } | null {
  const t = trimSpace(line);
  const c = t.indexOf(':');
  if (c <= 0 || (c + 1 < t.length && t[c + 1] !== ' ')) return null;
  const key = t.slice(0, c);
  let value = trimSpace(t.slice(c + 1));
  if (value.startsWith('#')) {
    value = '';
  } else {
    const h = value.indexOf(' #');
    if (h >= 0 && !/["']/.test(value.slice(0, h))) value = trimSpace(value.slice(0, h));
  }
  return { key: trimASCII(key, '"\''), value };
}

/**
 * expandFlow rewrites a key line whose inline value is a flow mapping
 * (`key: { a: 1 }`) as a block, preserving every value it declares; any
 * other line is left alone.
 */
function expandFlow(lines: string[], i: number): string[] {
  const value = splitKeyLine(lines[i]!)?.value ?? '';
  if (!value.startsWith('{')) return lines;
  let n: Node;
  try {
    n = unmarshalNode(Buffer.from(value));
  } catch (e) {
    if (e instanceof YAMLError) return lines;
    throw e;
  }
  if (n.content.length === 0 || n.content[0]!.kind !== MappingNode) return lines;
  const ind = ' '.repeat(lineIndent(lines[i]!));
  const t = trimSpace(lines[i]!);
  const head = ind + t.slice(0, t.indexOf(':')) + ':';
  return [...lines.slice(0, i), head, ...blockLines(n.content[0]!, ind + '  '), ...lines.slice(i + 1)];
}

/** blockLines renders a mapping node in block style: nested mappings as blocks, sequences and scalars inline (flow). */
function blockLines(m: Node, ind: string): string[] {
  const out: string[] = [];
  for (let k = 0; k + 1 < m.content.length; k += 2) {
    const key = m.content[k]!.value;
    const val = m.content[k + 1]!;
    if (val.kind === MappingNode && val.content.length > 0) {
      out.push(ind + key + ':');
      out.push(...blockLines(val, ind + '  '));
      continue;
    }
    val.style = FlowStyle;
    const b = marshalNode(val);
    out.push(ind + key + ': ' + trimSpace(b === null ? '' : decodeGoString(b)));
  }
  return out;
}

/**
 * ensureChild: the line of the child key of the node at i, inserting
 * `key:` at the end of its block when absent and expanding it when it is a
 * flow mapping.
 */
function ensureChild(lines: string[], i: number, key: string): [string[], number] {
  const j = findChild(lines, i, key);
  if (j >= 0) return [expandFlow(lines, j), j];
  const at = nodeEnd(lines, i);
  const line = ' '.repeat(childIndent(lines, i)) + key + ':';
  return [[...lines.slice(0, at), line, ...lines.slice(at)], at];
}

/** setLeaf sets `key: value` under the node at i: the existing line (and any block below it) replaced in place, else a new line first in the block. */
function setLeaf(lines: string[], i: number, key: string, value: string): string[] {
  const j = findChild(lines, i, key);
  if (j >= 0) {
    const ind = ' '.repeat(lineIndent(lines[j]!));
    return [...lines.slice(0, j), ind + key + ': ' + value, ...lines.slice(nodeEnd(lines, j))];
  }
  const line = ' '.repeat(childIndent(lines, i)) + key + ': ' + value;
  return [...lines.slice(0, i + 1), line, ...lines.slice(i + 1)];
}

/** dropNode removes the key line at j and its block. */
function dropNode(lines: string[], j: number): string[] {
  return [...lines.slice(0, j), ...lines.slice(nodeEnd(lines, j))];
}

/** hasChildren: whether the node at i declares any child. */
function hasChildren(lines: readonly string[], i: number): boolean {
  const end = nodeEnd(lines, i);
  for (let j = i + 1; j < end; j++) {
    if (isContentLine(lines[j]!)) return true;
  }
  return false;
}

/**
 * editStepsYAML applies one step-key write: set replaces (or inserts) the
 * addressed leaf line (models, skip, by, or a param under the entry's
 * params) with value — the yaml text stepLeafValue renders — creating the
 * steps section, the project, the step entry and its params block in block
 * style when absent; unset removes the line and then every entry the
 * removal left empty (a params block with no value, a step entry that
 * declares nothing, a project with no entry, an empty steps section), so a
 * cleared chain falls back one level. An unset of an absent key answers
 * text itself.
 */
export function editStepsYAML(text: string, sk: StepKey, value: string, set: boolean): string {
  let lines = text.split('\n');
  const trailingNL = text.endsWith('\n');
  if (trailingNL) lines = lines.slice(0, -1);
  const join = (ls: readonly string[]): string => {
    let out = ls.join('\n');
    if (trailingNL || (set && text === '')) out += '\n';
    return out;
  };
  if (set) {
    if (text === '') lines = [];
    let s: number;
    let p: number;
    let st: number;
    [lines, s] = ensureChild(lines, -1, 'steps');
    [lines, p] = ensureChild(lines, s, sk.project);
    [lines, st] = ensureChild(lines, p, sk.step);
    if (sk.leaf === StepLeafParams) {
      [lines, st] = ensureChild(lines, st, StepLeafParams);
      return join(setLeaf(lines, st, sk.param, value));
    }
    return join(setLeaf(lines, st, leafName(sk), value));
  }
  const s = findChild(lines, -1, 'steps');
  if (s < 0) return text;
  lines = expandFlow(lines, s);
  const p = findChild(lines, s, sk.project);
  if (p < 0) return text;
  lines = expandFlow(lines, p);
  const st = findChild(lines, p, sk.step);
  if (st < 0) return text;
  lines = expandFlow(lines, st);
  const m = findChild(lines, st, leafName(sk));
  if (m < 0) return text;
  if (sk.leaf === StepLeafParams) {
    lines = expandFlow(lines, m);
    const v = findChild(lines, m, sk.param);
    if (v < 0) return text;
    lines = dropNode(lines, v);
    if (hasChildren(lines, m)) return join(lines);
  }
  lines = dropNode(lines, m);
  if (!hasChildren(lines, st)) {
    lines = dropNode(lines, st);
    if (!hasChildren(lines, p)) {
      lines = dropNode(lines, p);
      if (!hasChildren(lines, s)) lines = dropNode(lines, s);
    }
  }
  return join(lines);
}

// ---------------------------------------------------------------------------
// yaml.Marshal(*Node) for the flow-styled nodes blockLines renders: a port
// of yaml.v3's encoder.node (encode.go) over the emitter (emitterc.go).
// Go's emitter functions answer false with emitter.problem set and the
// encoder's must() turns that into a returned error; here the problem is
// thrown (EmitterProblem) and marshalNode answers null, which blockLines
// reads as Go's nil out (its error is ignored).

type Bytes = Uint8Array;
const EMPTY: Bytes = new Uint8Array(0);

class EmitterProblem extends Error {}

/** yaml_event_t, the fields the emitter reads. */
interface Ev {
  typ: number;
  anchor: Bytes;
  tag: Bytes;
  value: Bytes;
  implicit: boolean;
  quoted_implicit: boolean;
  style: number;
  head_comment: Bytes;
  line_comment: Bytes;
  foot_comment: Bytes;
  tail_comment: Bytes;
}

function ev(typ: number, f: Partial<Ev> = {}): Ev {
  return {
    typ, anchor: EMPTY, tag: EMPTY, value: EMPTY, implicit: false, quoted_implicit: false, style: 0,
    head_comment: EMPTY, line_comment: EMPTY, foot_comment: EMPTY, tail_comment: EMPTY, ...f,
  };
}

function bytesOf(s: string): Bytes {
  return Buffer.from(s);
}

// yaml_emitter_state_t
const EMIT_STREAM_START_STATE = 0;
const EMIT_FIRST_DOCUMENT_START_STATE = 1;
const EMIT_DOCUMENT_START_STATE = 2;
const EMIT_DOCUMENT_CONTENT_STATE = 3;
const EMIT_DOCUMENT_END_STATE = 4;
const EMIT_FLOW_SEQUENCE_FIRST_ITEM_STATE = 5;
const EMIT_FLOW_SEQUENCE_TRAIL_ITEM_STATE = 6;
const EMIT_FLOW_SEQUENCE_ITEM_STATE = 7;
const EMIT_FLOW_MAPPING_FIRST_KEY_STATE = 8;
const EMIT_FLOW_MAPPING_TRAIL_KEY_STATE = 9;
const EMIT_FLOW_MAPPING_KEY_STATE = 10;
const EMIT_FLOW_MAPPING_SIMPLE_VALUE_STATE = 11;
const EMIT_FLOW_MAPPING_VALUE_STATE = 12;
const EMIT_BLOCK_SEQUENCE_FIRST_ITEM_STATE = 13;
const EMIT_BLOCK_SEQUENCE_ITEM_STATE = 14;
const EMIT_BLOCK_MAPPING_FIRST_KEY_STATE = 15;
const EMIT_BLOCK_MAPPING_KEY_STATE = 16;
const EMIT_BLOCK_MAPPING_SIMPLE_VALUE_STATE = 17;
const EMIT_BLOCK_MAPPING_VALUE_STATE = 18;
const EMIT_END_STATE = 19;

interface TagDirective {
  handle: Bytes;
  prefix: Bytes;
}

const default_tag_directives: TagDirective[] = [
  { handle: bytesOf('!'), prefix: bytesOf('!') },
  { handle: bytesOf('!!'), prefix: bytesOf('tag:yaml.org,2002:') },
];

/** yaml_emitter_t as yaml.v3's newEncoder sets it up (unicode on, best_width -1, the encoder's indent 4). */
class Emitter {
  out: number[] = [];
  canonical = false;
  best_indent = 4;
  best_width = -1;
  unicode = true;

  states: number[] = [];
  state = EMIT_STREAM_START_STATE;
  events: Ev[] = [];
  events_head = 0;
  indents: number[] = [];
  tag_directives: TagDirective[] = [];
  indent = 0;
  flow_level = 0;

  root_context = false;
  sequence_context = false;
  mapping_context = false;
  simple_key_context = false;

  line = 0;
  column = 0;
  whitespace = false;
  indention = false;
  open_ended = false;
  space_above = false;
  foot_indent = 0;

  // anchor_data
  anchor: Bytes | null = null;
  alias = false;
  // tag_data
  tag_handle: Bytes | null = null;
  tag_suffix: Bytes | null = null;
  // scalar_data
  scalar_value: Bytes | null = null;
  multiline = false;
  flow_plain_allowed = false;
  block_plain_allowed = false;
  single_quoted_allowed = false;
  block_allowed = false;
  scalar_style = 0;

  head_comment: Bytes = EMPTY;
  line_comment: Bytes = EMPTY;
  foot_comment: Bytes = EMPTY;
  tail_comment: Bytes = EMPTY;
}

function set_emitter_error(problem: string): never {
  throw new EmitterProblem(problem);
}

function len(b: Bytes | null): number {
  return b === null ? 0 : b.length;
}

/** is_ascii */
function is_ascii(b: Bytes, i: number): boolean {
  return at(b, i) <= 0x7f;
}

/** is_printable */
function is_printable(b: Bytes, i: number): boolean {
  const c = at(b, i);
  return c === 0x0a ||
    (c >= 0x20 && c <= 0x7e) ||
    (c === 0xc2 && at(b, i + 1) >= 0xa0) ||
    (c > 0xc2 && c < 0xed) ||
    (c === 0xed && at(b, i + 1) < 0xa0) ||
    c === 0xee ||
    (c === 0xef &&
      !(at(b, i + 1) === 0xbb && at(b, i + 2) === 0xbf) &&
      !(at(b, i + 1) === 0xbf && (at(b, i + 2) === 0xbe || at(b, i + 2) === 0xbf)));
}

function put(e: Emitter, value: number): void {
  e.out.push(value);
  e.column++;
}

function put_break(e: Emitter): void {
  e.out.push(0x0a);
  if (e.column === 0) e.space_above = true;
  e.column = 0;
  e.line++;
  e.indention = true;
}

/** write: copy the character at s[i] (answers the index after it). */
function write(e: Emitter, s: Bytes, i: number): number {
  const w = width(at(s, i));
  if (w === 0) throw new YAMLPanic('unknown character width');
  at(s, i + w - 1);
  for (let k = 0; k < w; k++) e.out.push(s[i + k]!);
  e.column++;
  return i + w;
}

function write_all(e: Emitter, s: Bytes): void {
  for (let i = 0; i < s.length;) i = write(e, s, i);
}

function write_break(e: Emitter, s: Bytes, i: number): number {
  if (at(s, i) === 0x0a) {
    put_break(e);
    return i + 1;
  }
  i = write(e, s, i);
  if (e.column === 0) e.space_above = true;
  e.column = 0;
  e.line++;
  e.indention = true;
  return i;
}

function yaml_emitter_emit(e: Emitter, event: Ev): void {
  e.events.push(event);
  while (!yaml_emitter_need_more_events(e)) {
    const head = e.events[e.events_head]!;
    yaml_emitter_analyze_event(e, head);
    yaml_emitter_state_machine(e, head);
    e.events_head++;
  }
}

function yaml_emitter_need_more_events(e: Emitter): boolean {
  if (e.events_head === e.events.length) return true;
  let accumulate: number;
  switch (e.events[e.events_head]!.typ) {
    case yaml_DOCUMENT_START_EVENT:
      accumulate = 1;
      break;
    case yaml_SEQUENCE_START_EVENT:
      accumulate = 2;
      break;
    case yaml_MAPPING_START_EVENT:
      accumulate = 3;
      break;
    default:
      return false;
  }
  if (e.events.length - e.events_head > accumulate) return false;
  let level = 0;
  for (let i = e.events_head; i < e.events.length; i++) {
    switch (e.events[i]!.typ) {
      case yaml_STREAM_START_EVENT:
      case yaml_DOCUMENT_START_EVENT:
      case yaml_SEQUENCE_START_EVENT:
      case yaml_MAPPING_START_EVENT:
        level++;
        break;
      case yaml_STREAM_END_EVENT:
      case yaml_DOCUMENT_END_EVENT:
      case yaml_SEQUENCE_END_EVENT:
      case yaml_MAPPING_END_EVENT:
        level--;
        break;
    }
    if (level === 0) return false;
  }
  return true;
}

function bytesEqual(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function hasPrefix(s: Bytes, prefix: Bytes): boolean {
  return s.length >= prefix.length && bytesEqual(s.subarray(0, prefix.length), prefix);
}

function yaml_emitter_append_tag_directive(e: Emitter, value: TagDirective, allow_duplicates: boolean): void {
  for (const d of e.tag_directives) {
    if (bytesEqual(value.handle, d.handle)) {
      if (allow_duplicates) return;
      set_emitter_error('duplicate %TAG directive');
    }
  }
  e.tag_directives.push({ handle: value.handle, prefix: value.prefix });
}

function yaml_emitter_increase_indent(e: Emitter, flow: boolean, indentless: boolean): void {
  e.indents.push(e.indent);
  if (e.indent < 0) {
    e.indent = flow ? e.best_indent : 0;
  } else if (!indentless) {
    if (e.states[e.states.length - 1] === EMIT_BLOCK_SEQUENCE_ITEM_STATE) {
      e.indent += 2;
    } else {
      e.indent = e.best_indent * Math.trunc((e.indent + e.best_indent) / e.best_indent);
    }
  }
}

function popState(e: Emitter): void {
  e.state = e.states.pop()!;
}

function popIndent(e: Emitter): void {
  e.indent = e.indents.pop()!;
}

function yaml_emitter_state_machine(e: Emitter, event: Ev): void {
  switch (e.state) {
    case EMIT_STREAM_START_STATE:
      return yaml_emitter_emit_stream_start(e, event);
    case EMIT_FIRST_DOCUMENT_START_STATE:
      return yaml_emitter_emit_document_start(e, event, true);
    case EMIT_DOCUMENT_START_STATE:
      return yaml_emitter_emit_document_start(e, event, false);
    case EMIT_DOCUMENT_CONTENT_STATE:
      return yaml_emitter_emit_document_content(e, event);
    case EMIT_DOCUMENT_END_STATE:
      return yaml_emitter_emit_document_end(e, event);
    case EMIT_FLOW_SEQUENCE_FIRST_ITEM_STATE:
      return yaml_emitter_emit_flow_sequence_item(e, event, true, false);
    case EMIT_FLOW_SEQUENCE_TRAIL_ITEM_STATE:
      return yaml_emitter_emit_flow_sequence_item(e, event, false, true);
    case EMIT_FLOW_SEQUENCE_ITEM_STATE:
      return yaml_emitter_emit_flow_sequence_item(e, event, false, false);
    case EMIT_FLOW_MAPPING_FIRST_KEY_STATE:
      return yaml_emitter_emit_flow_mapping_key(e, event, true, false);
    case EMIT_FLOW_MAPPING_TRAIL_KEY_STATE:
      return yaml_emitter_emit_flow_mapping_key(e, event, false, true);
    case EMIT_FLOW_MAPPING_KEY_STATE:
      return yaml_emitter_emit_flow_mapping_key(e, event, false, false);
    case EMIT_FLOW_MAPPING_SIMPLE_VALUE_STATE:
      return yaml_emitter_emit_flow_mapping_value(e, event, true);
    case EMIT_FLOW_MAPPING_VALUE_STATE:
      return yaml_emitter_emit_flow_mapping_value(e, event, false);
    case EMIT_BLOCK_SEQUENCE_FIRST_ITEM_STATE:
    case EMIT_BLOCK_SEQUENCE_ITEM_STATE:
    case EMIT_BLOCK_MAPPING_FIRST_KEY_STATE:
    case EMIT_BLOCK_MAPPING_KEY_STATE:
    case EMIT_BLOCK_MAPPING_SIMPLE_VALUE_STATE:
    case EMIT_BLOCK_MAPPING_VALUE_STATE:
      // Unreachable here: the root of every marshalNode is flow-styled (or
      // a scalar or alias), and everything under a flow collection is flow.
      throw new Error('yamledit: the block emitter states are not ported (unreachable for a flow-styled root)');
    case EMIT_END_STATE:
      return set_emitter_error('expected nothing after STREAM-END');
  }
  throw new YAMLPanic('invalid emitter state');
}

function yaml_emitter_emit_stream_start(e: Emitter, event: Ev): void {
  if (event.typ !== yaml_STREAM_START_EVENT) set_emitter_error('expected STREAM-START');
  if (e.best_indent < 2 || e.best_indent > 9) e.best_indent = 2;
  if (e.best_width >= 0 && e.best_width <= e.best_indent * 2) e.best_width = 80;
  if (e.best_width < 0) e.best_width = 2 ** 31 - 1;
  e.indent = -1;
  e.line = 0;
  e.column = 0;
  e.whitespace = true;
  e.indention = true;
  e.space_above = true;
  e.foot_indent = -1;
  e.state = EMIT_FIRST_DOCUMENT_START_STATE;
}

function yaml_emitter_emit_document_start(e: Emitter, event: Ev, first: boolean): void {
  if (event.typ === yaml_DOCUMENT_START_EVENT) {
    // marshalNode's document start carries no %YAML or %TAG directive
    for (const d of default_tag_directives) yaml_emitter_append_tag_directive(e, d, true);
    let implicit = event.implicit;
    if (!first || e.canonical) implicit = false;
    if (!implicit) {
      yaml_emitter_write_indent(e);
      yaml_emitter_write_indicator(e, bytesOf('---'), true, false, false);
      yaml_emitter_write_indent(e);
    }
    if (e.head_comment.length > 0) {
      yaml_emitter_process_head_comment(e);
      put_break(e);
    }
    e.state = EMIT_DOCUMENT_CONTENT_STATE;
    return;
  }
  if (event.typ === yaml_STREAM_END_EVENT) {
    if (e.open_ended) {
      yaml_emitter_write_indicator(e, bytesOf('...'), true, false, false);
      yaml_emitter_write_indent(e);
    }
    e.state = EMIT_END_STATE;
    return;
  }
  set_emitter_error('expected DOCUMENT-START or STREAM-END');
}

function yaml_emitter_emit_document_content(e: Emitter, event: Ev): void {
  e.states.push(EMIT_DOCUMENT_END_STATE);
  yaml_emitter_process_head_comment(e);
  yaml_emitter_emit_node(e, event, true, false, false, false);
  yaml_emitter_process_line_comment(e);
  yaml_emitter_process_foot_comment(e);
}

function yaml_emitter_emit_document_end(e: Emitter, event: Ev): void {
  if (event.typ !== yaml_DOCUMENT_END_EVENT) set_emitter_error('expected DOCUMENT-END');
  e.foot_indent = 0;
  yaml_emitter_process_foot_comment(e);
  e.foot_indent = -1;
  yaml_emitter_write_indent(e);
  if (!event.implicit) {
    yaml_emitter_write_indicator(e, bytesOf('...'), true, false, false);
    yaml_emitter_write_indent(e);
  }
  e.state = EMIT_DOCUMENT_START_STATE;
  e.tag_directives = [];
}

function commentsPending(e: Emitter): boolean {
  return e.line_comment.length + e.foot_comment.length + e.tail_comment.length > 0;
}

function yaml_emitter_emit_flow_sequence_item(e: Emitter, event: Ev, first: boolean, trail: boolean): void {
  if (first) {
    yaml_emitter_write_indicator(e, bytesOf('['), true, true, false);
    yaml_emitter_increase_indent(e, true, false);
    e.flow_level++;
  }
  if (event.typ === yaml_SEQUENCE_END_EVENT) {
    if (e.canonical && !first && !trail) yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
    e.flow_level--;
    popIndent(e);
    if (e.column === 0 || (e.canonical && !first)) yaml_emitter_write_indent(e);
    yaml_emitter_write_indicator(e, bytesOf(']'), false, false, false);
    yaml_emitter_process_line_comment(e);
    yaml_emitter_process_foot_comment(e);
    popState(e);
    return;
  }
  if (!first && !trail) yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
  yaml_emitter_process_head_comment(e);
  if (e.column === 0) yaml_emitter_write_indent(e);
  if (e.canonical || e.column > e.best_width) yaml_emitter_write_indent(e);
  e.states.push(commentsPending(e) ? EMIT_FLOW_SEQUENCE_TRAIL_ITEM_STATE : EMIT_FLOW_SEQUENCE_ITEM_STATE);
  yaml_emitter_emit_node(e, event, false, true, false, false);
  if (commentsPending(e)) yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
  yaml_emitter_process_line_comment(e);
  yaml_emitter_process_foot_comment(e);
}

function yaml_emitter_emit_flow_mapping_key(e: Emitter, event: Ev, first: boolean, trail: boolean): void {
  if (first) {
    yaml_emitter_write_indicator(e, bytesOf('{'), true, true, false);
    yaml_emitter_increase_indent(e, true, false);
    e.flow_level++;
  }
  if (event.typ === yaml_MAPPING_END_EVENT) {
    if ((e.canonical || e.head_comment.length + e.foot_comment.length + e.tail_comment.length > 0) && !first && !trail) {
      yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
    }
    yaml_emitter_process_head_comment(e);
    e.flow_level--;
    popIndent(e);
    if (e.canonical && !first) yaml_emitter_write_indent(e);
    yaml_emitter_write_indicator(e, bytesOf('}'), false, false, false);
    yaml_emitter_process_line_comment(e);
    yaml_emitter_process_foot_comment(e);
    popState(e);
    return;
  }
  if (!first && !trail) yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
  yaml_emitter_process_head_comment(e);
  if (e.column === 0) yaml_emitter_write_indent(e);
  if (e.canonical || e.column > e.best_width) yaml_emitter_write_indent(e);
  if (!e.canonical && yaml_emitter_check_simple_key(e)) {
    e.states.push(EMIT_FLOW_MAPPING_SIMPLE_VALUE_STATE);
    yaml_emitter_emit_node(e, event, false, false, true, true);
    return;
  }
  yaml_emitter_write_indicator(e, bytesOf('?'), true, false, false);
  e.states.push(EMIT_FLOW_MAPPING_VALUE_STATE);
  yaml_emitter_emit_node(e, event, false, false, true, false);
}

function yaml_emitter_emit_flow_mapping_value(e: Emitter, event: Ev, simple: boolean): void {
  if (simple) {
    yaml_emitter_write_indicator(e, bytesOf(':'), false, false, false);
  } else {
    if (e.canonical || e.column > e.best_width) yaml_emitter_write_indent(e);
    yaml_emitter_write_indicator(e, bytesOf(':'), true, false, false);
  }
  e.states.push(commentsPending(e) ? EMIT_FLOW_MAPPING_TRAIL_KEY_STATE : EMIT_FLOW_MAPPING_KEY_STATE);
  yaml_emitter_emit_node(e, event, false, false, true, false);
  if (commentsPending(e)) yaml_emitter_write_indicator(e, bytesOf(','), false, false, false);
  yaml_emitter_process_line_comment(e);
  yaml_emitter_process_foot_comment(e);
}

function yaml_emitter_emit_node(e: Emitter, event: Ev, root: boolean, sequence: boolean, mapping: boolean, simple_key: boolean): void {
  e.root_context = root;
  e.sequence_context = sequence;
  e.mapping_context = mapping;
  e.simple_key_context = simple_key;
  switch (event.typ) {
    case yaml_ALIAS_EVENT:
      return yaml_emitter_emit_alias(e);
    case yaml_SCALAR_EVENT:
      return yaml_emitter_emit_scalar(e, event);
    case yaml_SEQUENCE_START_EVENT:
      return yaml_emitter_emit_sequence_start(e, event);
    case yaml_MAPPING_START_EVENT:
      return yaml_emitter_emit_mapping_start(e, event);
    default:
      set_emitter_error(`expected SCALAR, SEQUENCE-START, MAPPING-START, or ALIAS, but got ${eventString(event.typ)}`);
  }
}

function yaml_emitter_emit_alias(e: Emitter): void {
  yaml_emitter_process_anchor(e);
  popState(e);
}

function yaml_emitter_emit_scalar(e: Emitter, event: Ev): void {
  yaml_emitter_select_scalar_style(e, event);
  yaml_emitter_process_anchor(e);
  yaml_emitter_process_tag(e);
  yaml_emitter_increase_indent(e, true, false);
  yaml_emitter_process_scalar(e);
  popIndent(e);
  popState(e);
}

function yaml_emitter_emit_sequence_start(e: Emitter, event: Ev): void {
  yaml_emitter_process_anchor(e);
  yaml_emitter_process_tag(e);
  if (e.flow_level > 0 || e.canonical || event.style === yaml_FLOW_SEQUENCE_STYLE || yaml_emitter_check_empty_sequence(e)) {
    e.state = EMIT_FLOW_SEQUENCE_FIRST_ITEM_STATE;
  } else {
    e.state = EMIT_BLOCK_SEQUENCE_FIRST_ITEM_STATE;
  }
}

function yaml_emitter_emit_mapping_start(e: Emitter, event: Ev): void {
  yaml_emitter_process_anchor(e);
  yaml_emitter_process_tag(e);
  if (e.flow_level > 0 || e.canonical || event.style === yaml_FLOW_MAPPING_STYLE || yaml_emitter_check_empty_mapping(e)) {
    e.state = EMIT_FLOW_MAPPING_FIRST_KEY_STATE;
  } else {
    e.state = EMIT_BLOCK_MAPPING_FIRST_KEY_STATE;
  }
}

function yaml_emitter_check_empty_sequence(e: Emitter): boolean {
  if (e.events.length - e.events_head < 2) return false;
  return e.events[e.events_head]!.typ === yaml_SEQUENCE_START_EVENT && e.events[e.events_head + 1]!.typ === yaml_SEQUENCE_END_EVENT;
}

function yaml_emitter_check_empty_mapping(e: Emitter): boolean {
  if (e.events.length - e.events_head < 2) return false;
  return e.events[e.events_head]!.typ === yaml_MAPPING_START_EVENT && e.events[e.events_head + 1]!.typ === yaml_MAPPING_END_EVENT;
}

function yaml_emitter_check_simple_key(e: Emitter): boolean {
  let length = 0;
  switch (e.events[e.events_head]!.typ) {
    case yaml_ALIAS_EVENT:
      length += len(e.anchor);
      break;
    case yaml_SCALAR_EVENT:
      if (e.multiline) return false;
      length += len(e.anchor) + len(e.tag_handle) + len(e.tag_suffix) + len(e.scalar_value);
      break;
    case yaml_SEQUENCE_START_EVENT:
      if (!yaml_emitter_check_empty_sequence(e)) return false;
      length += len(e.anchor) + len(e.tag_handle) + len(e.tag_suffix);
      break;
    case yaml_MAPPING_START_EVENT:
      if (!yaml_emitter_check_empty_mapping(e)) return false;
      length += len(e.anchor) + len(e.tag_handle) + len(e.tag_suffix);
      break;
    default:
      return false;
  }
  return length <= 128;
}

function yaml_emitter_select_scalar_style(e: Emitter, event: Ev): void {
  const no_tag = len(e.tag_handle) === 0 && len(e.tag_suffix) === 0;
  if (no_tag && !event.implicit && !event.quoted_implicit) set_emitter_error('neither tag nor implicit flags are specified');
  let style = event.style;
  if (style === yaml_ANY_SCALAR_STYLE) style = yaml_PLAIN_SCALAR_STYLE;
  if (e.canonical) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
  if (e.simple_key_context && e.multiline) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
  if (style === yaml_PLAIN_SCALAR_STYLE) {
    if ((e.flow_level > 0 && !e.flow_plain_allowed) || (e.flow_level === 0 && !e.block_plain_allowed)) {
      style = yaml_SINGLE_QUOTED_SCALAR_STYLE;
    }
    if (len(e.scalar_value) === 0 && (e.flow_level > 0 || e.simple_key_context)) style = yaml_SINGLE_QUOTED_SCALAR_STYLE;
    if (no_tag && !event.implicit) style = yaml_SINGLE_QUOTED_SCALAR_STYLE;
  }
  if (style === yaml_SINGLE_QUOTED_SCALAR_STYLE) {
    if (!e.single_quoted_allowed) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
  }
  if (style === yaml_LITERAL_SCALAR_STYLE || style === yaml_FOLDED_SCALAR_STYLE) {
    if (!e.block_allowed || e.flow_level > 0 || e.simple_key_context) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
  }
  if (no_tag && !event.quoted_implicit && style !== yaml_PLAIN_SCALAR_STYLE) e.tag_handle = bytesOf('!');
  e.scalar_style = style;
}

function yaml_emitter_process_anchor(e: Emitter): void {
  if (e.anchor === null) return;
  yaml_emitter_write_indicator(e, bytesOf(e.alias ? '*' : '&'), true, false, false);
  yaml_emitter_write_anchor(e, e.anchor);
}

function yaml_emitter_process_tag(e: Emitter): void {
  if (len(e.tag_handle) === 0 && len(e.tag_suffix) === 0) return;
  if (len(e.tag_handle) > 0) {
    yaml_emitter_write_tag_handle(e, e.tag_handle!);
    if (len(e.tag_suffix) > 0) yaml_emitter_write_tag_content(e, e.tag_suffix!, false);
  } else {
    yaml_emitter_write_indicator(e, bytesOf('!<'), true, false, false);
    yaml_emitter_write_tag_content(e, e.tag_suffix!, false);
    yaml_emitter_write_indicator(e, bytesOf('>'), false, false, false);
  }
}

function yaml_emitter_process_scalar(e: Emitter): void {
  const value = e.scalar_value ?? EMPTY;
  switch (e.scalar_style) {
    case yaml_PLAIN_SCALAR_STYLE:
      return yaml_emitter_write_plain_scalar(e, value, !e.simple_key_context);
    case yaml_SINGLE_QUOTED_SCALAR_STYLE:
      return yaml_emitter_write_single_quoted_scalar(e, value, !e.simple_key_context);
    case yaml_DOUBLE_QUOTED_SCALAR_STYLE:
      return yaml_emitter_write_double_quoted_scalar(e, value, !e.simple_key_context);
    case yaml_LITERAL_SCALAR_STYLE:
      return yaml_emitter_write_literal_scalar(e, value);
    case yaml_FOLDED_SCALAR_STYLE:
      return yaml_emitter_write_folded_scalar(e, value);
  }
  throw new YAMLPanic('unknown scalar style');
}

function yaml_emitter_process_head_comment(e: Emitter): void {
  if (e.tail_comment.length > 0) {
    yaml_emitter_write_indent(e);
    yaml_emitter_write_comment(e, e.tail_comment);
    e.tail_comment = EMPTY;
    e.foot_indent = e.indent;
    if (e.foot_indent < 0) e.foot_indent = 0;
  }
  if (e.head_comment.length === 0) return;
  yaml_emitter_write_indent(e);
  yaml_emitter_write_comment(e, e.head_comment);
  e.head_comment = EMPTY;
}

function yaml_emitter_process_line_comment(e: Emitter): void {
  if (e.line_comment.length === 0) return;
  if (!e.whitespace) put(e, 0x20);
  yaml_emitter_write_comment(e, e.line_comment);
  e.line_comment = EMPTY;
}

function yaml_emitter_process_foot_comment(e: Emitter): void {
  if (e.foot_comment.length === 0) return;
  yaml_emitter_write_indent(e);
  yaml_emitter_write_comment(e, e.foot_comment);
  e.foot_comment = EMPTY;
  e.foot_indent = e.indent;
  if (e.foot_indent < 0) e.foot_indent = 0;
}

function yaml_emitter_analyze_anchor(e: Emitter, anchor: Bytes, alias: boolean): void {
  if (anchor.length === 0) set_emitter_error(alias ? 'alias value must not be empty' : 'anchor value must not be empty');
  for (let i = 0; i < anchor.length; i += width(anchor[i]!)) {
    if (!is_alpha(anchor, i)) {
      set_emitter_error(alias ? 'alias value must contain alphanumerical characters only' : 'anchor value must contain alphanumerical characters only');
    }
  }
  e.anchor = anchor;
  e.alias = alias;
}

function yaml_emitter_analyze_tag(e: Emitter, tag: Bytes): void {
  if (tag.length === 0) set_emitter_error('tag value must not be empty');
  for (const d of e.tag_directives) {
    if (hasPrefix(tag, d.prefix)) {
      e.tag_handle = d.handle;
      e.tag_suffix = tag.subarray(d.prefix.length);
      return;
    }
  }
  e.tag_suffix = tag;
}

function yaml_emitter_analyze_scalar(e: Emitter, value: Bytes): void {
  let block_indicators = false;
  let flow_indicators = false;
  let line_breaks = false;
  let special_characters = false;
  let tab_characters = false;
  let leading_space = false;
  let leading_break = false;
  let trailing_space = false;
  let trailing_break = false;
  let break_space = false;
  let space_break = false;
  let preceded_by_whitespace = false;
  let followed_by_whitespace = false;
  let previous_space = false;
  let previous_break = false;

  e.scalar_value = value;
  if (value.length === 0) {
    e.multiline = false;
    e.flow_plain_allowed = false;
    e.block_plain_allowed = true;
    e.single_quoted_allowed = true;
    e.block_allowed = false;
    return;
  }
  if (value.length >= 3 && ((value[0] === 0x2d && value[1] === 0x2d && value[2] === 0x2d) || (value[0] === 0x2e && value[1] === 0x2e && value[2] === 0x2e))) {
    block_indicators = true;
    flow_indicators = true;
  }
  preceded_by_whitespace = true;
  for (let i = 0, w = 0; i < value.length; i += w) {
    w = width(value[i]!);
    followed_by_whitespace = i + w >= value.length || is_blank(value, i + w);
    const c = value[i]!;
    if (i === 0) {
      switch (c) {
        case 0x23: case 0x2c: case 0x5b: case 0x5d: case 0x7b: case 0x7d: case 0x26: case 0x2a: case 0x21: // # , [ ] { } & * !
        case 0x7c: case 0x3e: case 0x27: case 0x22: case 0x25: case 0x40: case 0x60: // | > ' " % @ `
          flow_indicators = true;
          block_indicators = true;
          break;
        case 0x3f: case 0x3a: // ? :
          flow_indicators = true;
          if (followed_by_whitespace) block_indicators = true;
          break;
        case 0x2d: // -
          if (followed_by_whitespace) {
            flow_indicators = true;
            block_indicators = true;
          }
          break;
      }
    } else {
      switch (c) {
        case 0x2c: case 0x3f: case 0x5b: case 0x5d: case 0x7b: case 0x7d: // , ? [ ] { }
          flow_indicators = true;
          break;
        case 0x3a: // :
          flow_indicators = true;
          if (followed_by_whitespace) block_indicators = true;
          break;
        case 0x23: // #
          if (preceded_by_whitespace) {
            flow_indicators = true;
            block_indicators = true;
          }
          break;
      }
    }
    if (c === 0x09) {
      tab_characters = true;
    } else if (!is_printable(value, i) || (!is_ascii(value, i) && !e.unicode)) {
      special_characters = true;
    }
    if (is_space(value, i)) {
      if (i === 0) leading_space = true;
      if (i + width(c) === value.length) trailing_space = true;
      if (previous_break) break_space = true;
      previous_space = true;
      previous_break = false;
    } else if (is_break(value, i)) {
      line_breaks = true;
      if (i === 0) leading_break = true;
      if (i + width(c) === value.length) trailing_break = true;
      if (previous_space) space_break = true;
      previous_space = false;
      previous_break = true;
    } else {
      previous_space = false;
      previous_break = false;
    }
    preceded_by_whitespace = is_blankz(value, i);
  }
  e.multiline = line_breaks;
  e.flow_plain_allowed = true;
  e.block_plain_allowed = true;
  e.single_quoted_allowed = true;
  e.block_allowed = true;
  if (leading_space || leading_break || trailing_space || trailing_break) {
    e.flow_plain_allowed = false;
    e.block_plain_allowed = false;
  }
  if (trailing_space) e.block_allowed = false;
  if (break_space) {
    e.flow_plain_allowed = false;
    e.block_plain_allowed = false;
    e.single_quoted_allowed = false;
  }
  if (space_break || tab_characters || special_characters) {
    e.flow_plain_allowed = false;
    e.block_plain_allowed = false;
    e.single_quoted_allowed = false;
  }
  if (space_break || special_characters) e.block_allowed = false;
  if (line_breaks) {
    e.flow_plain_allowed = false;
    e.block_plain_allowed = false;
  }
  if (flow_indicators) e.flow_plain_allowed = false;
  if (block_indicators) e.block_plain_allowed = false;
}

function yaml_emitter_analyze_event(e: Emitter, event: Ev): void {
  e.anchor = null;
  e.tag_handle = null;
  e.tag_suffix = null;
  e.scalar_value = null;
  if (event.head_comment.length > 0) e.head_comment = event.head_comment;
  if (event.line_comment.length > 0) e.line_comment = event.line_comment;
  if (event.foot_comment.length > 0) e.foot_comment = event.foot_comment;
  if (event.tail_comment.length > 0) e.tail_comment = event.tail_comment;
  switch (event.typ) {
    case yaml_ALIAS_EVENT:
      yaml_emitter_analyze_anchor(e, event.anchor, true);
      break;
    case yaml_SCALAR_EVENT:
      if (event.anchor.length > 0) yaml_emitter_analyze_anchor(e, event.anchor, false);
      if (event.tag.length > 0 && (e.canonical || (!event.implicit && !event.quoted_implicit))) yaml_emitter_analyze_tag(e, event.tag);
      yaml_emitter_analyze_scalar(e, event.value);
      break;
    case yaml_SEQUENCE_START_EVENT:
    case yaml_MAPPING_START_EVENT:
      if (event.anchor.length > 0) yaml_emitter_analyze_anchor(e, event.anchor, false);
      if (event.tag.length > 0 && (e.canonical || !event.implicit)) yaml_emitter_analyze_tag(e, event.tag);
      break;
  }
}

function yaml_emitter_write_indent(e: Emitter): void {
  let indent = e.indent;
  if (indent < 0) indent = 0;
  if (!e.indention || e.column > indent || (e.column === indent && !e.whitespace)) put_break(e);
  if (e.foot_indent === indent) put_break(e);
  while (e.column < indent) put(e, 0x20);
  e.whitespace = true;
  e.space_above = false;
  e.foot_indent = -1;
}

function yaml_emitter_write_indicator(e: Emitter, indicator: Bytes, need_whitespace: boolean, is_whitespace: boolean, is_indention: boolean): void {
  if (need_whitespace && !e.whitespace) put(e, 0x20);
  write_all(e, indicator);
  e.whitespace = is_whitespace;
  e.indention = e.indention && is_indention;
  e.open_ended = false;
}

function yaml_emitter_write_anchor(e: Emitter, value: Bytes): void {
  write_all(e, value);
  e.whitespace = false;
  e.indention = false;
}

function yaml_emitter_write_tag_handle(e: Emitter, value: Bytes): void {
  if (!e.whitespace) put(e, 0x20);
  write_all(e, value);
  e.whitespace = false;
  e.indention = false;
}

const TAG_URI_KEEP = new Set(Array.from(';/?:@&=+$,_.~*\'()[]', (c) => c.charCodeAt(0)));

function hexDigit(d: number): number {
  return d < 10 ? d + 0x30 : d + 0x41 - 10;
}

function yaml_emitter_write_tag_content(e: Emitter, value: Bytes, need_whitespace: boolean): void {
  if (need_whitespace && !e.whitespace) put(e, 0x20);
  for (let i = 0; i < value.length;) {
    const must_write = TAG_URI_KEEP.has(value[i]!) || is_alpha(value, i);
    if (must_write) {
      i = write(e, value, i);
    } else {
      const w = width(value[i]!);
      for (let k = 0; k < w; k++) {
        const octet = at(value, i);
        i++;
        put(e, 0x25);
        put(e, hexDigit(octet >> 4));
        put(e, hexDigit(octet & 0x0f));
      }
    }
  }
  e.whitespace = false;
  e.indention = false;
}

function yaml_emitter_write_plain_scalar(e: Emitter, value: Bytes, allow_breaks: boolean): void {
  if (value.length > 0 && !e.whitespace) put(e, 0x20);
  let spaces = false;
  let breaks = false;
  for (let i = 0; i < value.length;) {
    if (is_space(value, i)) {
      if (allow_breaks && !spaces && e.column > e.best_width && !is_space(value, i + 1)) {
        yaml_emitter_write_indent(e);
        i += width(value[i]!);
      } else {
        i = write(e, value, i);
      }
      spaces = true;
    } else if (is_break(value, i)) {
      if (!breaks && value[i] === 0x0a) put_break(e);
      i = write_break(e, value, i);
      breaks = true;
    } else {
      if (breaks) yaml_emitter_write_indent(e);
      i = write(e, value, i);
      e.indention = false;
      spaces = false;
      breaks = false;
    }
  }
  if (value.length > 0) e.whitespace = false;
  e.indention = false;
  if (e.root_context) e.open_ended = true;
}

function yaml_emitter_write_single_quoted_scalar(e: Emitter, value: Bytes, allow_breaks: boolean): void {
  yaml_emitter_write_indicator(e, bytesOf('\''), true, false, false);
  let spaces = false;
  let breaks = false;
  for (let i = 0; i < value.length;) {
    if (is_space(value, i)) {
      if (allow_breaks && !spaces && e.column > e.best_width && i > 0 && i < value.length - 1 && !is_space(value, i + 1)) {
        yaml_emitter_write_indent(e);
        i += width(value[i]!);
      } else {
        i = write(e, value, i);
      }
      spaces = true;
    } else if (is_break(value, i)) {
      if (!breaks && value[i] === 0x0a) put_break(e);
      i = write_break(e, value, i);
      breaks = true;
    } else {
      if (breaks) yaml_emitter_write_indent(e);
      if (value[i] === 0x27) put(e, 0x27);
      i = write(e, value, i);
      e.indention = false;
      spaces = false;
      breaks = false;
    }
  }
  yaml_emitter_write_indicator(e, bytesOf('\''), false, false, false);
  e.whitespace = false;
  e.indention = false;
}

const DQ_SHORT: ReadonlyMap<number, string> = new Map([
  [0x00, '0'], [0x07, 'a'], [0x08, 'b'], [0x09, 't'], [0x0a, 'n'], [0x0b, 'v'], [0x0c, 'f'], [0x0d, 'r'], [0x1b, 'e'],
  [0x22, '"'], [0x5c, '\\'], [0x85, 'N'], [0xa0, '_'], [0x2028, 'L'], [0x2029, 'P'],
]);

function yaml_emitter_write_double_quoted_scalar(e: Emitter, value: Bytes, allow_breaks: boolean): void {
  let spaces = false;
  yaml_emitter_write_indicator(e, bytesOf('"'), true, false, false);
  for (let i = 0; i < value.length;) {
    if (!is_printable(value, i) || (!e.unicode && !is_ascii(value, i)) || is_bom(value, i) || is_break(value, i) ||
      value[i] === 0x22 || value[i] === 0x5c) {
      let octet = value[i]!;
      let w = 0;
      let v = 0;
      if ((octet & 0x80) === 0x00) {
        w = 1;
        v = octet & 0x7f;
      } else if ((octet & 0xe0) === 0xc0) {
        w = 2;
        v = octet & 0x1f;
      } else if ((octet & 0xf0) === 0xe0) {
        w = 3;
        v = octet & 0x0f;
      } else if ((octet & 0xf8) === 0xf0) {
        w = 4;
        v = octet & 0x07;
      }
      // A continuation byte here (w = 0) loops forever in Go; text from
      // the yaml reader is valid UTF-8, so it never comes.
      if (w === 0) throw new YAMLPanic('yamledit: invalid UTF-8 in a double-quoted scalar');
      for (let k = 1; k < w; k++) {
        octet = at(value, i + k);
        v = (v << 6) + (octet & 0x3f);
      }
      i += w;
      put(e, 0x5c);
      const short = DQ_SHORT.get(v);
      if (short !== undefined) {
        put(e, short.charCodeAt(0));
      } else {
        if (v <= 0xff) {
          put(e, 0x78);
          w = 2;
        } else if (v <= 0xffff) {
          put(e, 0x75);
          w = 4;
        } else {
          put(e, 0x55);
          w = 8;
        }
        for (let k = (w - 1) * 4; k >= 0; k -= 4) put(e, hexDigit((v >> k) & 0x0f));
      }
      spaces = false;
    } else if (is_space(value, i)) {
      if (allow_breaks && !spaces && e.column > e.best_width && i > 0 && i < value.length - 1) {
        yaml_emitter_write_indent(e);
        if (is_space(value, i + 1)) put(e, 0x5c);
        i += width(value[i]!);
      } else {
        i = write(e, value, i);
      }
      spaces = true;
    } else {
      i = write(e, value, i);
      spaces = false;
    }
  }
  yaml_emitter_write_indicator(e, bytesOf('"'), false, false, false);
  e.whitespace = false;
  e.indention = false;
}

function yaml_emitter_write_block_scalar_hints(e: Emitter, value: Bytes): void {
  if (is_space(value, 0) || is_break(value, 0)) {
    yaml_emitter_write_indicator(e, Uint8Array.of(0x30 + e.best_indent), false, false, false);
  }
  e.open_ended = false;
  let chomp_hint = 0;
  if (value.length === 0) {
    chomp_hint = 0x2d;
  } else {
    let i = value.length - 1;
    while ((at(value, i) & 0xc0) === 0x80) i--;
    if (!is_break(value, i)) {
      chomp_hint = 0x2d;
    } else if (i === 0) {
      chomp_hint = 0x2b;
      e.open_ended = true;
    } else {
      i--;
      while ((at(value, i) & 0xc0) === 0x80) i--;
      if (is_break(value, i)) {
        chomp_hint = 0x2b;
        e.open_ended = true;
      }
    }
  }
  if (chomp_hint !== 0) yaml_emitter_write_indicator(e, Uint8Array.of(chomp_hint), false, false, false);
}

function yaml_emitter_write_literal_scalar(e: Emitter, value: Bytes): void {
  yaml_emitter_write_indicator(e, bytesOf('|'), true, false, false);
  yaml_emitter_write_block_scalar_hints(e, value);
  yaml_emitter_process_line_comment(e);
  e.whitespace = true;
  let breaks = true;
  for (let i = 0; i < value.length;) {
    if (is_break(value, i)) {
      i = write_break(e, value, i);
      breaks = true;
    } else {
      if (breaks) yaml_emitter_write_indent(e);
      i = write(e, value, i);
      e.indention = false;
      breaks = false;
    }
  }
}

function yaml_emitter_write_folded_scalar(e: Emitter, value: Bytes): void {
  yaml_emitter_write_indicator(e, bytesOf('>'), true, false, false);
  yaml_emitter_write_block_scalar_hints(e, value);
  yaml_emitter_process_line_comment(e);
  e.whitespace = true;
  let breaks = true;
  let leading_spaces = true;
  for (let i = 0; i < value.length;) {
    if (is_break(value, i)) {
      if (!breaks && !leading_spaces && value[i] === 0x0a) {
        let k = 0;
        while (is_break(value, k)) k += width(value[k]!);
        if (!is_blankz(value, k)) put_break(e);
      }
      i = write_break(e, value, i);
      breaks = true;
    } else {
      if (breaks) {
        yaml_emitter_write_indent(e);
        leading_spaces = is_blank(value, i);
      }
      if (!breaks && is_space(value, i) && !is_space(value, i + 1) && e.column > e.best_width) {
        yaml_emitter_write_indent(e);
        i += width(value[i]!);
      } else {
        i = write(e, value, i);
      }
      e.indention = false;
      breaks = false;
    }
  }
}

function yaml_emitter_write_comment(e: Emitter, comment: Bytes): void {
  let breaks = false;
  let pound = false;
  for (let i = 0; i < comment.length;) {
    if (is_break(comment, i)) {
      i = write_break(e, comment, i);
      breaks = true;
      pound = false;
    } else {
      if (breaks) yaml_emitter_write_indent(e);
      if (!pound) {
        if (comment[i] !== 0x23) {
          put(e, 0x23);
          put(e, 0x20);
        }
        pound = true;
      }
      i = write(e, comment, i);
      e.indention = false;
      breaks = false;
    }
  }
  if (!breaks) put_break(e);
  e.whitespace = true;
}

// encode.go: encoder.node and emitScalar, for a yaml.Node tree.

function emitScalar(e: Emitter, value: string, anchor: string, tag: string, style: number, head: string, line: string, foot: string, tail: string): void {
  const implicit = tag === '';
  if (!implicit) tag = longTag(tag);
  yaml_emitter_emit(e, ev(yaml_SCALAR_EVENT, {
    anchor: bytesOf(anchor), tag: bytesOf(tag), value: bytesOf(value), implicit, quoted_implicit: implicit, style,
    head_comment: bytesOf(head), line_comment: bytesOf(line), foot_comment: bytesOf(foot), tail_comment: bytesOf(tail),
  }));
}

function encodeNode(e: Emitter, node: Node, tail: string): void {
  if (node.kind === 0 && isZeroNode(node)) {
    emitScalar(e, 'null', '', '', yaml_PLAIN_SCALAR_STYLE, '', '', '', '');
    return;
  }
  let tag = node.tag;
  const stag = shortTag(tag);
  let forceQuoting = false;
  if (tag !== '' && (node.style & TaggedStyle) === 0) {
    if (node.kind === ScalarNode) {
      if (stag === strTag && (node.style & (SingleQuotedStyle | DoubleQuotedStyle | LiteralStyle | FoldedStyle)) !== 0) {
        tag = '';
      } else {
        const [rtag] = resolve('', node.value);
        if (rtag === stag) {
          tag = '';
        } else if (stag === strTag) {
          tag = '';
          forceQuoting = true;
        }
      }
    } else {
      let rtag = '';
      if (node.kind === MappingNode) rtag = mapTag;
      else if (node.kind === SequenceNode) rtag = seqTag;
      if (rtag === stag) tag = '';
    }
  }
  switch (node.kind) {
    case DocumentNode:
      yaml_emitter_emit(e, ev(yaml_DOCUMENT_START_EVENT, { implicit: true, head_comment: bytesOf(node.headComment) }));
      for (const c of node.content) encodeNode(e, c, '');
      yaml_emitter_emit(e, ev(yaml_DOCUMENT_END_EVENT, { implicit: true, foot_comment: bytesOf(node.footComment) }));
      return;
    case SequenceNode: {
      const style = (node.style & FlowStyle) !== 0 ? yaml_FLOW_SEQUENCE_STYLE : yaml_BLOCK_SEQUENCE_STYLE;
      yaml_emitter_emit(e, ev(yaml_SEQUENCE_START_EVENT, {
        anchor: bytesOf(node.anchor), tag: bytesOf(longTag(tag)), implicit: tag === '', style, head_comment: bytesOf(node.headComment),
      }));
      for (const c of node.content) encodeNode(e, c, '');
      yaml_emitter_emit(e, ev(yaml_SEQUENCE_END_EVENT, { line_comment: bytesOf(node.lineComment), foot_comment: bytesOf(node.footComment) }));
      return;
    }
    case MappingNode: {
      const style = (node.style & FlowStyle) !== 0 ? yaml_FLOW_MAPPING_STYLE : yaml_BLOCK_MAPPING_STYLE;
      yaml_emitter_emit(e, ev(yaml_MAPPING_START_EVENT, {
        anchor: bytesOf(node.anchor), tag: bytesOf(longTag(tag)), implicit: tag === '', style,
        tail_comment: bytesOf(tail), head_comment: bytesOf(node.headComment),
      }));
      // a key's foot comment moves to the next key (the last one to the mapping end)
      let ktail = '';
      for (let i = 0; i + 1 < node.content.length; i += 2) {
        let k = node.content[i]!;
        const foot = k.footComment;
        if (foot !== '') k = { ...k, footComment: '' };
        encodeNode(e, k, ktail);
        ktail = foot;
        encodeNode(e, node.content[i + 1]!, '');
      }
      yaml_emitter_emit(e, ev(yaml_MAPPING_END_EVENT, {
        tail_comment: bytesOf(ktail), line_comment: bytesOf(node.lineComment), foot_comment: bytesOf(node.footComment),
      }));
      return;
    }
    case AliasNode:
      yaml_emitter_emit(e, ev(yaml_ALIAS_EVENT, {
        anchor: bytesOf(node.value), head_comment: bytesOf(node.headComment), line_comment: bytesOf(node.lineComment),
        foot_comment: bytesOf(node.footComment),
      }));
      return;
    case ScalarNode: {
      const value = node.value;
      if (!value.isWellFormed()) {
        // Go marshals an invalid UTF-8 value as !!binary base64; a value the
        // yaml reader produced is always valid UTF-8 (B1's Node strings
        // carry no lone surrogate), so this port leaves that path out.
        throw new Error('yamledit: marshalling an invalid UTF-8 scalar is not ported (unreachable for parsed nodes)');
      }
      let style = yaml_PLAIN_SCALAR_STYLE;
      if ((node.style & DoubleQuotedStyle) !== 0) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
      else if ((node.style & SingleQuotedStyle) !== 0) style = yaml_SINGLE_QUOTED_SCALAR_STYLE;
      else if ((node.style & LiteralStyle) !== 0) style = yaml_LITERAL_SCALAR_STYLE;
      else if ((node.style & FoldedStyle) !== 0) style = yaml_FOLDED_SCALAR_STYLE;
      else if (value.includes('\n')) style = yaml_LITERAL_SCALAR_STYLE;
      else if (forceQuoting) style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
      emitScalar(e, value, node.anchor, tag, style, node.headComment, node.lineComment, node.footComment, tail);
      return;
    }
  }
  throw new YAMLError(`yaml: cannot encode node with unknown kind ${node.kind}`);
}

/** yaml.Marshal(node) for a *yaml.Node: the bytes, or null where Go returns an error (and a nil out). */
function marshalNode(node: Node): Bytes | null {
  const e = new Emitter();
  try {
    yaml_emitter_emit(e, ev(yaml_STREAM_START_EVENT));
    if (node.kind === DocumentNode) {
      encodeNode(e, node, '');
    } else {
      yaml_emitter_emit(e, ev(yaml_DOCUMENT_START_EVENT, { implicit: true }));
      encodeNode(e, node, '');
      yaml_emitter_emit(e, ev(yaml_DOCUMENT_END_EVENT, { implicit: true }));
    }
    e.open_ended = false;
    yaml_emitter_emit(e, ev(yaml_STREAM_END_EVENT));
  } catch (err) {
    if (err instanceof EmitterProblem || err instanceof YAMLError) return null;
    throw err;
  }
  return Uint8Array.from(e.out);
}
