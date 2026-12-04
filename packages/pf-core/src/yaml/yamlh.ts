// yamlh.ts — the parser half of gopkg.in/yaml.v3 v3.0.1 yamlh.go and
// yamlprivateh.go in TS (polyforge#286 dev.29 B1): token, event, mark and
// parser state types, their constants, and the byte-class helpers. The
// emitter types are not ported.
//
// Ported from yamlh.go / yamlprivateh.go: Copyright (c) 2011-2019 Canonical
// Ltd, Copyright (c) 2006-2010 Kirill Simonov; MIT license.
//
// Representation notes (the same for every file of this port):
// - A Go []byte that the scanner grows is a JS number[] (`Bytes`); a nil
//   slice is null where Go tells nil from empty (anchors, stem comments).
// - yaml_mark_t is an immutable object: code that changes a mark builds a
//   new one, so sharing a reference is Go's copy by value.
// - Byte reads of the working buffer go through a bounds check that raises
//   Go's "index out of range" panic (YAMLPanic), as a Go slice would.

import { indexPanic } from './errors.ts';

export type Bytes = number[];

export interface Mark {
  readonly index: number;
  readonly line: number;
  readonly column: number;
}

export const ZERO_MARK: Mark = { index: 0, line: 0, column: 0 };

export function mark(index: number, line: number, column: number): Mark {
  return { index, line, column };
}

// yaml_encoding_t
export const yaml_ANY_ENCODING = 0;
export const yaml_UTF8_ENCODING = 1;
export const yaml_UTF16LE_ENCODING = 2;
export const yaml_UTF16BE_ENCODING = 3;

// yaml_error_type_t
export const yaml_NO_ERROR = 0;
export const yaml_MEMORY_ERROR = 1;
export const yaml_READER_ERROR = 2;
export const yaml_SCANNER_ERROR = 3;
export const yaml_PARSER_ERROR = 4;
export const yaml_COMPOSER_ERROR = 5;
export const yaml_WRITER_ERROR = 6;
export const yaml_EMITTER_ERROR = 7;

// yaml_scalar_style_t
export const yaml_ANY_SCALAR_STYLE = 0;
export const yaml_PLAIN_SCALAR_STYLE = 2;
export const yaml_SINGLE_QUOTED_SCALAR_STYLE = 4;
export const yaml_DOUBLE_QUOTED_SCALAR_STYLE = 8;
export const yaml_LITERAL_SCALAR_STYLE = 16;
export const yaml_FOLDED_SCALAR_STYLE = 32;

// yaml_sequence_style_t
export const yaml_ANY_SEQUENCE_STYLE = 0;
export const yaml_BLOCK_SEQUENCE_STYLE = 1;
export const yaml_FLOW_SEQUENCE_STYLE = 2;

// yaml_mapping_style_t
export const yaml_ANY_MAPPING_STYLE = 0;
export const yaml_BLOCK_MAPPING_STYLE = 1;
export const yaml_FLOW_MAPPING_STYLE = 2;

// yaml_token_type_t
export const yaml_NO_TOKEN = 0;
export const yaml_STREAM_START_TOKEN = 1;
export const yaml_STREAM_END_TOKEN = 2;
export const yaml_VERSION_DIRECTIVE_TOKEN = 3;
export const yaml_TAG_DIRECTIVE_TOKEN = 4;
export const yaml_DOCUMENT_START_TOKEN = 5;
export const yaml_DOCUMENT_END_TOKEN = 6;
export const yaml_BLOCK_SEQUENCE_START_TOKEN = 7;
export const yaml_BLOCK_MAPPING_START_TOKEN = 8;
export const yaml_BLOCK_END_TOKEN = 9;
export const yaml_FLOW_SEQUENCE_START_TOKEN = 10;
export const yaml_FLOW_SEQUENCE_END_TOKEN = 11;
export const yaml_FLOW_MAPPING_START_TOKEN = 12;
export const yaml_FLOW_MAPPING_END_TOKEN = 13;
export const yaml_BLOCK_ENTRY_TOKEN = 14;
export const yaml_FLOW_ENTRY_TOKEN = 15;
export const yaml_KEY_TOKEN = 16;
export const yaml_VALUE_TOKEN = 17;
export const yaml_ALIAS_TOKEN = 18;
export const yaml_ANCHOR_TOKEN = 19;
export const yaml_TAG_TOKEN = 20;
export const yaml_SCALAR_TOKEN = 21;

/** yaml_token_t */
export interface Token {
  typ: number;
  start_mark: Mark;
  end_mark: Mark;
  encoding: number;
  value: Bytes | null;
  suffix: Bytes | null;
  prefix: Bytes | null;
  style: number;
  major: number;
  minor: number;
}

export function newToken(typ: number, start_mark: Mark, end_mark: Mark): Token {
  return { typ, start_mark, end_mark, encoding: 0, value: null, suffix: null, prefix: null, style: 0, major: 0, minor: 0 };
}

// yaml_event_type_t
export const yaml_NO_EVENT = 0;
export const yaml_STREAM_START_EVENT = 1;
export const yaml_STREAM_END_EVENT = 2;
export const yaml_DOCUMENT_START_EVENT = 3;
export const yaml_DOCUMENT_END_EVENT = 4;
export const yaml_ALIAS_EVENT = 5;
export const yaml_SCALAR_EVENT = 6;
export const yaml_SEQUENCE_START_EVENT = 7;
export const yaml_SEQUENCE_END_EVENT = 8;
export const yaml_MAPPING_START_EVENT = 9;
export const yaml_MAPPING_END_EVENT = 10;
export const yaml_TAIL_COMMENT_EVENT = 11;

const eventStrings = [
  'none', 'stream start', 'stream end', 'document start', 'document end', 'alias', 'scalar',
  'sequence start', 'sequence end', 'mapping start', 'mapping end', 'tail comment',
];

/** yaml_event_type_t.String */
export function eventString(e: number): string {
  if (e < 0 || e >= eventStrings.length) return `unknown event ${e}`;
  return eventStrings[e]!;
}

export interface VersionDirective {
  major: number;
  minor: number;
}

/** yaml_tag_directive_t */
export interface TagDirective {
  handle: Bytes;
  prefix: Bytes;
}

/** yaml_event_t */
export interface Event {
  typ: number;
  start_mark: Mark;
  end_mark: Mark;
  encoding: number;
  version_directive: VersionDirective | null;
  tag_directives: TagDirective[] | null;
  head_comment: Bytes | null;
  line_comment: Bytes | null;
  foot_comment: Bytes | null;
  tail_comment: Bytes | null;
  anchor: Bytes | null;
  tag: Bytes | null;
  value: Bytes | null;
  implicit: boolean;
  quoted_implicit: boolean;
  style: number;
}

/** yaml_event_t{} */
export function newEvent(): Event {
  return {
    typ: yaml_NO_EVENT, start_mark: ZERO_MARK, end_mark: ZERO_MARK, encoding: 0,
    version_directive: null, tag_directives: null,
    head_comment: null, line_comment: null, foot_comment: null, tail_comment: null,
    anchor: null, tag: null, value: null, implicit: false, quoted_implicit: false, style: 0,
  };
}

/** *event = yaml_event_t{fields...} */
export function setEvent(event: Event, fields: Partial<Event>): void {
  Object.assign(event, newEvent(), fields);
}

export const yaml_NULL_TAG = 'tag:yaml.org,2002:null';
export const yaml_BOOL_TAG = 'tag:yaml.org,2002:bool';
export const yaml_STR_TAG = 'tag:yaml.org,2002:str';
export const yaml_INT_TAG = 'tag:yaml.org,2002:int';
export const yaml_FLOAT_TAG = 'tag:yaml.org,2002:float';
export const yaml_TIMESTAMP_TAG = 'tag:yaml.org,2002:timestamp';
export const yaml_SEQ_TAG = 'tag:yaml.org,2002:seq';
export const yaml_MAP_TAG = 'tag:yaml.org,2002:map';
export const yaml_BINARY_TAG = 'tag:yaml.org,2002:binary';
export const yaml_MERGE_TAG = 'tag:yaml.org,2002:merge';

/** yaml_simple_key_t */
export interface SimpleKey {
  possible: boolean;
  required: boolean;
  token_number: number;
  mark: Mark;
}

// yaml_parser_state_t
export const yaml_PARSE_STREAM_START_STATE = 0;
export const yaml_PARSE_IMPLICIT_DOCUMENT_START_STATE = 1;
export const yaml_PARSE_DOCUMENT_START_STATE = 2;
export const yaml_PARSE_DOCUMENT_CONTENT_STATE = 3;
export const yaml_PARSE_DOCUMENT_END_STATE = 4;
export const yaml_PARSE_BLOCK_NODE_STATE = 5;
export const yaml_PARSE_BLOCK_NODE_OR_INDENTLESS_SEQUENCE_STATE = 6;
export const yaml_PARSE_FLOW_NODE_STATE = 7;
export const yaml_PARSE_BLOCK_SEQUENCE_FIRST_ENTRY_STATE = 8;
export const yaml_PARSE_BLOCK_SEQUENCE_ENTRY_STATE = 9;
export const yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE = 10;
export const yaml_PARSE_BLOCK_MAPPING_FIRST_KEY_STATE = 11;
export const yaml_PARSE_BLOCK_MAPPING_KEY_STATE = 12;
export const yaml_PARSE_BLOCK_MAPPING_VALUE_STATE = 13;
export const yaml_PARSE_FLOW_SEQUENCE_FIRST_ENTRY_STATE = 14;
export const yaml_PARSE_FLOW_SEQUENCE_ENTRY_STATE = 15;
export const yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_KEY_STATE = 16;
export const yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_VALUE_STATE = 17;
export const yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_END_STATE = 18;
export const yaml_PARSE_FLOW_MAPPING_FIRST_KEY_STATE = 19;
export const yaml_PARSE_FLOW_MAPPING_KEY_STATE = 20;
export const yaml_PARSE_FLOW_MAPPING_VALUE_STATE = 21;
export const yaml_PARSE_FLOW_MAPPING_EMPTY_VALUE_STATE = 22;
export const yaml_PARSE_END_STATE = 23;

/** yaml_comment_t */
export interface Comment {
  scan_mark: Mark;
  token_mark: Mark;
  start_mark: Mark;
  end_mark: Mark;
  head: Bytes | null;
  line: Bytes | null;
  foot: Bytes | null;
}

// yamlprivateh.go sizes
export const input_raw_buffer_size = 512;
export const input_buffer_size = input_raw_buffer_size * 3;

/** The read side of yaml_parser_t's input: bytes and a read position. */
export interface ReadSource {
  input: Uint8Array;
  pos: number;
}

/** yaml_parser_t (parser fields only). */
export class YamlParser {
  error = yaml_NO_ERROR;
  problem = '';
  problem_offset = 0;
  problem_value = 0;
  problem_mark: Mark = ZERO_MARK;
  context = '';
  context_mark: Mark = ZERO_MARK;

  /** read_handler + input/input_reader: both Go handlers read the same way */
  source: ReadSource | null = null;

  eof = false;

  /** Go's buffer: `buffer` is the slice (its length is Go's len), over a fixed backing array of cap input_buffer_size */
  buffer_backing: Uint8Array = new Uint8Array(input_buffer_size);
  buffer: Uint8Array = this.buffer_backing.subarray(0, 0);
  buffer_pos = 0;

  unread = 0;
  newlines = 0;

  raw_buffer: Uint8Array = new Uint8Array(input_raw_buffer_size);
  /** len(parser.raw_buffer); its cap is input_raw_buffer_size */
  raw_buffer_len = 0;
  raw_buffer_pos = 0;

  encoding = yaml_ANY_ENCODING;

  offset = 0;
  mark: Mark = ZERO_MARK;

  head_comment: Bytes | null = null;
  line_comment: Bytes | null = null;
  foot_comment: Bytes | null = null;
  tail_comment: Bytes | null = null;
  stem_comment: Bytes | null = null;

  comments: Comment[] = [];
  comments_head = 0;

  stream_start_produced = false;
  stream_end_produced = false;

  flow_level = 0;

  /**
   * The tokens slice as Go holds it: `tokens` is the backing array (its JS
   * length is the slice's cap, see apic.ts), tokens_len the slice's len. A
   * reallocation replaces the array; a compaction copies within it.
   */
  tokens: Token[] = [];
  tokens_len = 0;
  tokens_head = 0;
  tokens_parsed = 0;
  token_available = false;

  indent = 0;
  indents: number[] = [];

  simple_key_allowed = false;
  simple_keys: SimpleKey[] = [];
  simple_keys_by_tok: Map<number, number> = new Map();

  state = yaml_PARSE_STREAM_START_STATE;
  states: number[] = [];
  marks: Mark[] = [];
  tag_directives: TagDirective[] = [];
}

/** parser.tokens[i], bounds-checked against the slice's len. */
export function tok(parser: YamlParser, i: number): Token {
  if (i < 0 || i >= parser.tokens_len) indexPanic(i, parser.tokens_len);
  return parser.tokens[i]!;
}

// ---------------------------------------------------------------------------
// yamlprivateh.go: byte classes. b is a Go slice (its .length is len);
// at() raises Go's index panic past the end.

/** b[i], bounds-checked as Go does. */
export function at(b: Uint8Array, i: number): number {
  const v = b[i];
  if (v === undefined) indexPanic(i, b.length);
  return v;
}

/** is_alpha */
export function is_alpha(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c >= 0x30 && c <= 0x39 || c >= 0x41 && c <= 0x5a || c >= 0x61 && c <= 0x7a || c === 0x5f || c === 0x2d;
}

/** is_digit */
export function is_digit(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c >= 0x30 && c <= 0x39;
}

/** as_digit */
export function as_digit(b: Uint8Array, i: number): number {
  return at(b, i) - 0x30;
}

/** is_hex */
export function is_hex(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c >= 0x30 && c <= 0x39 || c >= 0x41 && c <= 0x46 || c >= 0x61 && c <= 0x66;
}

/** as_hex */
export function as_hex(b: Uint8Array, i: number): number {
  const c = at(b, i);
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return c - 0x30;
}

/** is_z */
export function is_z(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x00;
}

/** is_bom (checks the start of the slice, as Go's does) */
export function is_bom(b: Uint8Array, _i: number): boolean {
  return at(b, 0) === 0xef && at(b, 1) === 0xbb && at(b, 2) === 0xbf;
}

/** is_space */
export function is_space(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x20;
}

/** is_tab */
export function is_tab(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x09;
}

/** is_blank */
export function is_blank(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c === 0x20 || c === 0x09;
}

/** is_break */
export function is_break(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c === 0x0d || c === 0x0a ||
    c === 0xc2 && at(b, i + 1) === 0x85 ||
    c === 0xe2 && at(b, i + 1) === 0x80 && at(b, i + 2) === 0xa8 ||
    c === 0xe2 && at(b, i + 1) === 0x80 && at(b, i + 2) === 0xa9;
}

/** is_crlf */
export function is_crlf(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x0d && at(b, i + 1) === 0x0a;
}

/** is_breakz */
export function is_breakz(b: Uint8Array, i: number): boolean {
  return is_break(b, i) || at(b, i) === 0;
}

/** is_spacez */
export function is_spacez(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x20 || is_breakz(b, i);
}

/** is_blankz */
export function is_blankz(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c === 0x20 || c === 0x09 || is_breakz(b, i);
}

/** width */
export function width(b: number): number {
  if ((b & 0x80) === 0x00) return 1;
  if ((b & 0xe0) === 0xc0) return 2;
  if ((b & 0xf0) === 0xe0) return 3;
  if ((b & 0xf8) === 0xf0) return 4;
  return 0;
}

// ---------------------------------------------------------------------------
// Go string(b []byte) for the JS side.

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * string(b) as a JS string. A Go string may hold invalid UTF-8 (a tag built
 * from URI escapes, a !!binary payload); each byte utf8.DecodeRune rejects
 * becomes U+FFFD, which is how Go's encoding/json and range loops read it.
 */
export function goString(b: ArrayLike<number> | null): string {
  if (b === null || b.length === 0) return '';
  const u = b instanceof Uint8Array ? b : Uint8Array.from(b as ArrayLike<number>);
  try {
    return utf8.decode(u);
  } catch {
    return decodeLossy(u);
  }
}

function decodeLossy(b: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < b.length) {
    const c = b[i]!;
    if (c < 0x80) {
      out += String.fromCharCode(c);
      i++;
      continue;
    }
    let n = 0;
    let min = 0;
    let r = 0;
    if (c >= 0xc2 && c <= 0xdf) { n = 1; r = c & 0x1f; min = 0x80; }
    else if (c >= 0xe0 && c <= 0xef) { n = 2; r = c & 0x0f; min = 0x800; }
    else if (c >= 0xf0 && c <= 0xf4) { n = 3; r = c & 0x07; min = 0x10000; }
    let ok = n > 0 && i + n < b.length + 1;
    for (let k = 1; ok && k <= n; k++) {
      const cc = b[i + k];
      if (cc === undefined || (cc & 0xc0) !== 0x80) ok = false;
      else r = (r << 6) | (cc & 0x3f);
    }
    if (ok && (r < min || r > 0x10ffff || (r >= 0xd800 && r <= 0xdfff))) ok = false;
    if (ok) {
      out += String.fromCodePoint(r);
      i += n + 1;
    } else {
      out += '�';
      i++;
    }
  }
  return out;
}

const enc = new TextEncoder();

/** []byte(s) */
export function goBytes(s: string): Bytes {
  return Array.from(enc.encode(s));
}

/** bytes.Equal */
export function bytesEqual(a: Bytes | null, b: Bytes | null): boolean {
  const la = a === null ? 0 : a.length;
  const lb = b === null ? 0 : b.length;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) if (a![i] !== b![i]) return false;
  return true;
}

/** append(dst, src...) for Bytes (dst may be nil). */
export function appendBytes(dst: Bytes | null, src: Bytes | null): Bytes | null {
  if (src === null || src.length === 0) return dst;
  const out = dst ?? [];
  for (let i = 0; i < src.length; i++) out.push(src[i]!);
  return out;
}
