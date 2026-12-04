// scannerc.ts — gopkg.in/yaml.v3 v3.0.1 scannerc.go in TS (polyforge#286
// dev.29 B1): the tokenizer, its simple-key and indentation bookkeeping,
// the comment scanner (head / line / foot comments) and every scanner
// error, function for function in Go's order. See scannerc.go's long
// introduction for the token grammar.
//
// Ported from scannerc.go: Copyright (c) 2011-2019 Canonical Ltd,
// Copyright (c) 2006-2010 Kirill Simonov; MIT license.

import { yaml_insert_token } from './apic.ts';
import { goPanic, idx } from './errors.ts';
import { yaml_parser_update_buffer } from './readerc.ts';
import {
  appendBytes, as_digit, as_hex, at, bytesEqual, goBytes, is_alpha, is_blank, is_blankz, is_bom, is_break,
  is_breakz, is_crlf, is_digit, is_hex, is_space, is_tab, is_z, mark, newToken, tok, width,
  yaml_ALIAS_TOKEN, yaml_ANCHOR_TOKEN, yaml_BLOCK_END_TOKEN, yaml_BLOCK_ENTRY_TOKEN, yaml_BLOCK_MAPPING_START_TOKEN,
  yaml_BLOCK_SEQUENCE_START_TOKEN, yaml_DOCUMENT_END_TOKEN, yaml_DOCUMENT_START_TOKEN, yaml_DOUBLE_QUOTED_SCALAR_STYLE,
  yaml_FLOW_ENTRY_TOKEN, yaml_FLOW_MAPPING_END_TOKEN, yaml_FLOW_MAPPING_START_TOKEN, yaml_FLOW_SEQUENCE_END_TOKEN,
  yaml_FLOW_SEQUENCE_START_TOKEN, yaml_FOLDED_SCALAR_STYLE, yaml_KEY_TOKEN, yaml_LITERAL_SCALAR_STYLE, yaml_NO_ERROR,
  yaml_PLAIN_SCALAR_STYLE, yaml_SCALAR_TOKEN, yaml_SCANNER_ERROR, yaml_SINGLE_QUOTED_SCALAR_STYLE,
  yaml_STREAM_END_TOKEN, yaml_STREAM_START_TOKEN, yaml_TAG_DIRECTIVE_TOKEN, yaml_TAG_TOKEN, yaml_VALUE_TOKEN,
  yaml_VERSION_DIRECTIVE_TOKEN, ZERO_MARK, type Bytes, type Mark, type SimpleKey, type Token, type YamlParser,
} from './yamlh.ts';

const YAML = goBytes('YAML');
const TAG = goBytes('TAG');

/** parser.buffer[parser.buffer_pos+k] */
function B(parser: YamlParser, k = 0): number {
  return at(parser.buffer, parser.buffer_pos + k);
}

/** cache: ensure that the buffer contains the required number of characters. */
function cache(parser: YamlParser, length: number): boolean {
  return parser.unread >= length || yaml_parser_update_buffer(parser, length);
}

/** skip: advance the buffer pointer. */
function skip(parser: YamlParser): void {
  if (!is_blank(parser.buffer, parser.buffer_pos)) parser.newlines = 0;
  const m = parser.mark;
  parser.mark = mark(m.index + 1, m.line, m.column + 1);
  parser.unread--;
  parser.buffer_pos += width(B(parser));
}

/** skip_line */
function skip_line(parser: YamlParser): void {
  if (is_crlf(parser.buffer, parser.buffer_pos)) {
    const m = parser.mark;
    parser.mark = mark(m.index + 2, m.line + 1, 0);
    parser.unread -= 2;
    parser.buffer_pos += 2;
    parser.newlines++;
  } else if (is_break(parser.buffer, parser.buffer_pos)) {
    const m = parser.mark;
    parser.mark = mark(m.index + 1, m.line + 1, 0);
    parser.unread--;
    parser.buffer_pos += width(B(parser));
    parser.newlines++;
  }
}

/** read: copy a character to a string buffer and advance pointers. */
function read(parser: YamlParser, s: Bytes | null): Bytes {
  if (!is_blank(parser.buffer, parser.buffer_pos)) parser.newlines = 0;
  const w = width(B(parser));
  if (w === 0) goPanic('invalid character sequence');
  const out = s ?? [];
  for (let k = 0; k < w; k++) out.push(B(parser, k));
  parser.buffer_pos += w;
  const m = parser.mark;
  parser.mark = mark(m.index + 1, m.line, m.column + 1);
  parser.unread--;
  return out;
}

/** read_line: copy a line break character to a string buffer and advance pointers. */
function read_line(parser: YamlParser, s: Bytes | null): Bytes | null {
  const buf = parser.buffer;
  const pos = parser.buffer_pos;
  let m = parser.mark;
  if (at(buf, pos) === 0x0d && at(buf, pos + 1) === 0x0a) {
    // CR LF . LF
    s = appendBytes(s, [0x0a]);
    parser.buffer_pos += 2;
    m = mark(m.index + 1, m.line, m.column);
    parser.unread--;
  } else if (at(buf, pos) === 0x0d || at(buf, pos) === 0x0a) {
    // CR|LF . LF
    s = appendBytes(s, [0x0a]);
    parser.buffer_pos += 1;
  } else if (at(buf, pos) === 0xc2 && at(buf, pos + 1) === 0x85) {
    // NEL . LF
    s = appendBytes(s, [0x0a]);
    parser.buffer_pos += 2;
  } else if (at(buf, pos) === 0xe2 && at(buf, pos + 1) === 0x80 && (at(buf, pos + 2) === 0xa8 || at(buf, pos + 2) === 0xa9)) {
    // LS|PS . LS|PS
    s = appendBytes(s, [at(buf, pos), at(buf, pos + 1), at(buf, pos + 2)]);
    parser.buffer_pos += 3;
  } else {
    return s;
  }
  parser.mark = mark(m.index + 1, m.line + 1, 0);
  parser.unread--;
  parser.newlines++;
  return s;
}

/** yaml_parser_scan: get the next token (returned in place of Go's out parameter; null = none). */
export function yaml_parser_scan(parser: YamlParser): { ok: boolean; token: Token | null } {
  // No tokens after STREAM-END or error.
  if (parser.stream_end_produced || parser.error !== yaml_NO_ERROR) return { ok: true, token: null };
  // Ensure that the tokens queue contains enough tokens.
  if (!parser.token_available) {
    if (!yaml_parser_fetch_more_tokens(parser)) return { ok: false, token: null };
  }
  // Fetch the next token from the queue.
  const token = tok(parser, parser.tokens_head);
  parser.tokens_head++;
  parser.tokens_parsed++;
  parser.token_available = false;
  if (token.typ === yaml_STREAM_END_TOKEN) parser.stream_end_produced = true;
  return { ok: true, token };
}

/** yaml_parser_set_scanner_error */
function yaml_parser_set_scanner_error(parser: YamlParser, context: string, context_mark: Mark, problem: string): boolean {
  parser.error = yaml_SCANNER_ERROR;
  parser.context = context;
  parser.context_mark = context_mark;
  parser.problem = problem;
  parser.problem_mark = parser.mark;
  return false;
}

/** yaml_parser_set_scanner_tag_error */
function yaml_parser_set_scanner_tag_error(parser: YamlParser, directive: boolean, context_mark: Mark, problem: string): boolean {
  let context = 'while parsing a tag';
  if (directive) context = 'while parsing a %TAG directive';
  return yaml_parser_set_scanner_error(parser, context, context_mark, problem);
}

/**
 * yaml_parser_fetch_more_tokens: ensure that the tokens queue contains at
 * least one token which can be returned to the Parser.
 */
export function yaml_parser_fetch_more_tokens(parser: YamlParser): boolean {
  // While we need more tokens to fetch, do it.
  for (;;) {
    // [Go] The comment parsing logic requires a lookahead of two tokens
    // so that foot comments may be parsed in time of associating them
    // with the tokens that are parsed before them, and also for line
    // comments to be transformed into head comments in some edge cases.
    if (parser.tokens_head < parser.tokens_len - 2) {
      // If a potential simple key is at the head position, we need to fetch
      // the next token to disambiguate it.
      const head_tok_idx = parser.simple_keys_by_tok.get(parser.tokens_parsed);
      if (head_tok_idx === undefined) break;
      const [valid, ok] = yaml_simple_key_is_valid(parser, idx(parser.simple_keys, head_tok_idx));
      if (!ok) return false;
      if (!valid) break;
    }
    // Fetch the next token.
    if (!yaml_parser_fetch_next_token(parser)) return false;
  }
  parser.token_available = true;
  return true;
}

/** yaml_parser_fetch_next_token: the dispatcher for token fetchers. */
function yaml_parser_fetch_next_token(parser: YamlParser): boolean {
  // Ensure that the buffer is initialized.
  if (!cache(parser, 1)) return false;

  // Check if we just started scanning.  Fetch STREAM-START then.
  if (!parser.stream_start_produced) return yaml_parser_fetch_stream_start(parser);

  const scan_mark = parser.mark;

  // Eat whitespaces and comments until we reach the next token.
  if (!yaml_parser_scan_to_next_token(parser)) return false;

  // [Go] While unrolling indents, transform the head comments of prior
  // indentation levels observed after scan_start into foot comments at
  // the respective indexes.

  // Check the indentation level against the current column.
  if (!yaml_parser_unroll_indent(parser, parser.mark.column, scan_mark)) return false;

  // Ensure that the buffer contains at least 4 characters.  4 is the length
  // of the longest indicators ('--- ' and '... ').
  if (!cache(parser, 4)) return false;

  // Is it the end of the stream?
  if (is_z(parser.buffer, parser.buffer_pos)) return yaml_parser_fetch_stream_end(parser);

  // Is it a directive?
  if (parser.mark.column === 0 && B(parser) === 0x25 /* % */) return yaml_parser_fetch_directive(parser);

  const buf = parser.buffer;
  const pos = parser.buffer_pos;

  // Is it the document start indicator?
  if (parser.mark.column === 0 && at(buf, pos) === 0x2d && at(buf, pos + 1) === 0x2d && at(buf, pos + 2) === 0x2d && is_blankz(buf, pos + 3)) {
    return yaml_parser_fetch_document_indicator(parser, yaml_DOCUMENT_START_TOKEN);
  }

  // Is it the document end indicator?
  if (parser.mark.column === 0 && at(buf, pos) === 0x2e && at(buf, pos + 1) === 0x2e && at(buf, pos + 2) === 0x2e && is_blankz(buf, pos + 3)) {
    return yaml_parser_fetch_document_indicator(parser, yaml_DOCUMENT_END_TOKEN);
  }

  let comment_mark = parser.mark;
  if (parser.tokens_len > 0 && (parser.flow_level === 0 && at(buf, pos) === 0x3a || parser.flow_level > 0 && at(buf, pos) === 0x2c)) {
    // Associate any following comments with the prior token.
    comment_mark = parser.tokens[parser.tokens_len - 1]!.start_mark;
  }

  const ok = yaml_parser_fetch_next_token_body(parser, buf, pos);

  // The deferred function.
  if (!ok) return false;
  if (parser.tokens_len > 0 && parser.tokens[parser.tokens_len - 1]!.typ === yaml_BLOCK_ENTRY_TOKEN) {
    // Sequence indicators alone have no line comments. It becomes
    // a head comment for whatever follows.
    return true;
  }
  if (!yaml_parser_scan_line_comment(parser, comment_mark)) return false;
  return true;
}

/** The part of yaml_parser_fetch_next_token after its defer. */
function yaml_parser_fetch_next_token_body(parser: YamlParser, buf: Uint8Array, pos: number): boolean {
  // Is it the flow sequence start indicator?
  if (at(buf, pos) === 0x5b /* [ */) return yaml_parser_fetch_flow_collection_start(parser, yaml_FLOW_SEQUENCE_START_TOKEN);

  const c = B(parser);
  // Is it the flow mapping start indicator?
  if (c === 0x7b /* { */) return yaml_parser_fetch_flow_collection_start(parser, yaml_FLOW_MAPPING_START_TOKEN);
  // Is it the flow sequence end indicator?
  if (c === 0x5d /* ] */) return yaml_parser_fetch_flow_collection_end(parser, yaml_FLOW_SEQUENCE_END_TOKEN);
  // Is it the flow mapping end indicator?
  if (c === 0x7d /* } */) return yaml_parser_fetch_flow_collection_end(parser, yaml_FLOW_MAPPING_END_TOKEN);
  // Is it the flow entry indicator?
  if (c === 0x2c /* , */) return yaml_parser_fetch_flow_entry(parser);
  // Is it the block entry indicator?
  if (c === 0x2d /* - */ && is_blankz(parser.buffer, parser.buffer_pos + 1)) return yaml_parser_fetch_block_entry(parser);
  // Is it the key indicator?
  if (c === 0x3f /* ? */ && (parser.flow_level > 0 || is_blankz(parser.buffer, parser.buffer_pos + 1))) return yaml_parser_fetch_key(parser);
  // Is it the value indicator?
  if (c === 0x3a /* : */ && (parser.flow_level > 0 || is_blankz(parser.buffer, parser.buffer_pos + 1))) return yaml_parser_fetch_value(parser);
  // Is it an alias?
  if (c === 0x2a /* * */) return yaml_parser_fetch_anchor(parser, yaml_ALIAS_TOKEN);
  // Is it an anchor?
  if (c === 0x26 /* & */) return yaml_parser_fetch_anchor(parser, yaml_ANCHOR_TOKEN);
  // Is it a tag?
  if (c === 0x21 /* ! */) return yaml_parser_fetch_tag(parser);
  // Is it a literal scalar?
  if (c === 0x7c /* | */ && parser.flow_level === 0) return yaml_parser_fetch_block_scalar(parser, true);
  // Is it a folded scalar?
  if (c === 0x3e /* > */ && parser.flow_level === 0) return yaml_parser_fetch_block_scalar(parser, false);
  // Is it a single-quoted scalar?
  if (c === 0x27 /* ' */) return yaml_parser_fetch_flow_scalar(parser, true);
  // Is it a double-quoted scalar?
  if (c === 0x22 /* " */) return yaml_parser_fetch_flow_scalar(parser, false);

  // Is it a plain scalar?
  //
  // A plain scalar may start with any non-blank characters except
  //
  //      '-', '?', ':', ',', '[', ']', '{', '}',
  //      '#', '&', '*', '!', '|', '>', '\'', '\"',
  //      '%', '@', '`'.
  //
  // In the block context (and, for the '-' indicator, in the flow context
  // too), it may also start with the characters
  //
  //      '-', '?', ':'
  //
  // if it is followed by a non-space character.
  //
  // The last rule is more restrictive than the specification requires.
  if (!(is_blankz(parser.buffer, parser.buffer_pos) || c === 0x2d || c === 0x3f || c === 0x3a || c === 0x2c || c === 0x5b ||
      c === 0x5d || c === 0x7b || c === 0x7d || c === 0x23 || c === 0x26 || c === 0x2a || c === 0x21 || c === 0x7c ||
      c === 0x3e || c === 0x27 || c === 0x22 || c === 0x25 || c === 0x40 || c === 0x60) ||
    (c === 0x2d && !is_blank(parser.buffer, parser.buffer_pos + 1)) ||
    (parser.flow_level === 0 && (c === 0x3f || c === 0x3a) && !is_blankz(parser.buffer, parser.buffer_pos + 1))) {
    return yaml_parser_fetch_plain_scalar(parser);
  }

  // If we don't determine the token type so far, it is an error.
  return yaml_parser_set_scanner_error(parser, 'while scanning for the next token', parser.mark,
    'found character that cannot start any token');
}

/** yaml_simple_key_is_valid: [valid, ok] */
function yaml_simple_key_is_valid(parser: YamlParser, simple_key: SimpleKey): [boolean, boolean] {
  if (!simple_key.possible) return [false, true];

  // The 1.2 specification says:
  //
  //     "If the ? indicator is omitted, parsing needs to see past the
  //     implicit key to recognize it as such. To limit the amount of
  //     lookahead required, the “:” indicator must appear at most 1024
  //     Unicode characters beyond the start of the key. In addition, the key
  //     is restricted to a single line."
  //
  if (simple_key.mark.line < parser.mark.line || simple_key.mark.index + 1024 < parser.mark.index) {
    // Check if the potential simple key to be removed is required.
    if (simple_key.required) {
      return [false, yaml_parser_set_scanner_error(parser, 'while scanning a simple key', simple_key.mark,
        "could not find expected ':'")];
    }
    simple_key.possible = false;
    return [false, true];
  }
  return [true, true];
}

/**
 * yaml_parser_save_simple_key: check if a simple key may start at the
 * current position and add it if needed.
 */
function yaml_parser_save_simple_key(parser: YamlParser): boolean {
  // A simple key is required at the current position if the scanner is in
  // the block context and the current column coincides with the indentation
  // level.
  const required = parser.flow_level === 0 && parser.indent === parser.mark.column;

  //
  // If the current position may start a simple key, save it.
  //
  if (parser.simple_key_allowed) {
    const simple_key: SimpleKey = {
      possible: true,
      required,
      token_number: parser.tokens_parsed + (parser.tokens_len - parser.tokens_head),
      mark: parser.mark,
    };
    if (!yaml_parser_remove_simple_key(parser)) return false;
    const i = parser.simple_keys.length - 1;
    idx(parser.simple_keys, i);
    parser.simple_keys[i] = simple_key;
    parser.simple_keys_by_tok.set(simple_key.token_number, i);
  }
  return true;
}

/** yaml_parser_remove_simple_key: remove a potential simple key at the current flow level. */
function yaml_parser_remove_simple_key(parser: YamlParser): boolean {
  const i = parser.simple_keys.length - 1;
  const key = idx(parser.simple_keys, i);
  if (key.possible) {
    // If the key is required, it is an error.
    if (key.required) {
      return yaml_parser_set_scanner_error(parser, 'while scanning a simple key', key.mark,
        "could not find expected ':'");
    }
    // Remove the key from the stack.
    key.possible = false;
    parser.simple_keys_by_tok.delete(key.token_number);
  }
  return true;
}

// max_flow_level limits the flow_level
const max_flow_level = 10000;

/** yaml_parser_increase_flow_level: increase the flow level and resize the simple key list if needed. */
function yaml_parser_increase_flow_level(parser: YamlParser): boolean {
  // Reset the simple key on the next level.
  parser.simple_keys.push({
    possible: false,
    required: false,
    token_number: parser.tokens_parsed + (parser.tokens_len - parser.tokens_head),
    mark: parser.mark,
  });

  // Increase the flow level.
  parser.flow_level++;
  if (parser.flow_level > max_flow_level) {
    return yaml_parser_set_scanner_error(parser, 'while increasing flow level',
      parser.simple_keys[parser.simple_keys.length - 1]!.mark, `exceeded max depth of ${max_flow_level}`);
  }
  return true;
}

/** yaml_parser_decrease_flow_level */
function yaml_parser_decrease_flow_level(parser: YamlParser): boolean {
  if (parser.flow_level > 0) {
    parser.flow_level--;
    const last = parser.simple_keys.length - 1;
    parser.simple_keys_by_tok.delete(idx(parser.simple_keys, last).token_number);
    parser.simple_keys.length = last;
  }
  return true;
}

// max_indents limits the indents stack size
const max_indents = 10000;

/**
 * yaml_parser_roll_indent: push the current indentation level to the stack
 * and set the new level the current column is greater than the indentation
 * level.  In this case, append or insert the specified token into the token
 * queue.
 */
function yaml_parser_roll_indent(parser: YamlParser, column: number, number: number, typ: number, m: Mark): boolean {
  // In the flow context, do nothing.
  if (parser.flow_level > 0) return true;

  if (parser.indent < column) {
    // Push the current indentation level to the stack and set the new
    // indentation level.
    parser.indents.push(parser.indent);
    parser.indent = column;
    if (parser.indents.length > max_indents) {
      return yaml_parser_set_scanner_error(parser, 'while increasing indent level',
        idx(parser.simple_keys, parser.simple_keys.length - 1).mark, `exceeded max depth of ${max_indents}`);
    }

    // Create a token and insert it into the queue.
    const token = newToken(typ, m, m);
    if (number > -1) number -= parser.tokens_parsed;
    yaml_insert_token(parser, number, token);
  }
  return true;
}

/**
 * yaml_parser_unroll_indent: pop indentation levels from the indents stack
 * until the current level becomes less or equal to the column.  For each
 * indentation level, append the BLOCK-END token.
 */
function yaml_parser_unroll_indent(parser: YamlParser, column: number, scan_mark: Mark): boolean {
  // In the flow context, do nothing.
  if (parser.flow_level > 0) return true;

  let block_mark = mark(scan_mark.index - 1, scan_mark.line, scan_mark.column);

  // Loop through the indentation levels in the stack.
  while (parser.indent > column) {
    // [Go] Reposition the end token before potential following
    //      foot comments of parent blocks. For that, search
    //      backwards for recent comments that were at the same
    //      indent as the block that is ending now.
    let stop_index = block_mark.index;
    for (let i = parser.comments.length - 1; i >= 0; i--) {
      const comment = parser.comments[i]!;
      if (comment.end_mark.index < stop_index) {
        // Don't go back beyond the start of the comment/whitespace scan, unless column < 0.
        // If requested indent column is < 0, then the document is over and everything else
        // is a foot anyway.
        break;
      }
      if (comment.start_mark.column === parser.indent + 1) {
        // This is a good match. But maybe there's a former comment
        // at that same indent level, so keep searching.
        block_mark = comment.start_mark;
      }
      // While the end of the former comment matches with
      // the start of the following one, we know there's
      // nothing in between and scanning is still safe.
      stop_index = comment.scan_mark.index;
    }

    // Create a token and append it to the queue.
    const token = newToken(yaml_BLOCK_END_TOKEN, block_mark, block_mark);
    yaml_insert_token(parser, -1, token);

    // Pop the indentation level.
    parser.indent = idx(parser.indents, parser.indents.length - 1);
    parser.indents.length = parser.indents.length - 1;
  }
  return true;
}

/** yaml_parser_fetch_stream_start: initialize the scanner and produce the STREAM-START token. */
function yaml_parser_fetch_stream_start(parser: YamlParser): boolean {
  // Set the initial indentation.
  parser.indent = -1;

  // Initialize the simple key stack.
  parser.simple_keys.push({ possible: false, required: false, token_number: 0, mark: ZERO_MARK });

  parser.simple_keys_by_tok = new Map();

  // A simple key is allowed at the beginning of the stream.
  parser.simple_key_allowed = true;

  // We have started.
  parser.stream_start_produced = true;

  // Create the STREAM-START token and append it to the queue.
  const token = newToken(yaml_STREAM_START_TOKEN, parser.mark, parser.mark);
  token.encoding = parser.encoding;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_stream_end: produce the STREAM-END token and shut down the scanner. */
function yaml_parser_fetch_stream_end(parser: YamlParser): boolean {
  // Force new line.
  if (parser.mark.column !== 0) {
    parser.mark = mark(parser.mark.index, parser.mark.line + 1, 0);
  }

  // Reset the indentation level.
  if (!yaml_parser_unroll_indent(parser, -1, parser.mark)) return false;

  // Reset simple keys.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  parser.simple_key_allowed = false;

  // Create the STREAM-END token and append it to the queue.
  const token = newToken(yaml_STREAM_END_TOKEN, parser.mark, parser.mark);
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_directive: produce a VERSION-DIRECTIVE or TAG-DIRECTIVE token. */
function yaml_parser_fetch_directive(parser: YamlParser): boolean {
  // Reset the indentation level.
  if (!yaml_parser_unroll_indent(parser, -1, parser.mark)) return false;

  // Reset simple keys.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  parser.simple_key_allowed = false;

  // Create the YAML-DIRECTIVE or TAG-DIRECTIVE token.
  const token = yaml_parser_scan_directive(parser);
  if (token === null) return false;
  // Append the token to the queue.
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_document_indicator: produce the DOCUMENT-START or DOCUMENT-END token. */
function yaml_parser_fetch_document_indicator(parser: YamlParser, typ: number): boolean {
  // Reset the indentation level.
  if (!yaml_parser_unroll_indent(parser, -1, parser.mark)) return false;

  // Reset simple keys.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  parser.simple_key_allowed = false;

  // Consume the token.
  const start_mark = parser.mark;

  skip(parser);
  skip(parser);
  skip(parser);

  const end_mark = parser.mark;

  // Create the DOCUMENT-START or DOCUMENT-END token.
  const token = newToken(typ, start_mark, end_mark);
  // Append the token to the queue.
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_flow_collection_start: produce the FLOW-SEQUENCE-START or FLOW-MAPPING-START token. */
function yaml_parser_fetch_flow_collection_start(parser: YamlParser, typ: number): boolean {
  // The indicators '[' and '{' may start a simple key.
  if (!yaml_parser_save_simple_key(parser)) return false;

  // Increase the flow level.
  if (!yaml_parser_increase_flow_level(parser)) return false;

  // A simple key may follow the indicators '[' and '{'.
  parser.simple_key_allowed = true;

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the FLOW-SEQUENCE-START of FLOW-MAPPING-START token.
  const token = newToken(typ, start_mark, end_mark);
  // Append the token to the queue.
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_flow_collection_end: produce the FLOW-SEQUENCE-END or FLOW-MAPPING-END token. */
function yaml_parser_fetch_flow_collection_end(parser: YamlParser, typ: number): boolean {
  // Reset any potential simple key on the current flow level.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  // Decrease the flow level.
  if (!yaml_parser_decrease_flow_level(parser)) return false;

  // No simple keys after the indicators ']' and '}'.
  parser.simple_key_allowed = false;

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the FLOW-SEQUENCE-END of FLOW-MAPPING-END token.
  const token = newToken(typ, start_mark, end_mark);
  // Append the token to the queue.
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_flow_entry: produce the FLOW-ENTRY token. */
function yaml_parser_fetch_flow_entry(parser: YamlParser): boolean {
  // Reset any potential simple keys on the current flow level.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  // Simple keys are allowed after ','.
  parser.simple_key_allowed = true;

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the FLOW-ENTRY token and append it to the queue.
  const token = newToken(yaml_FLOW_ENTRY_TOKEN, start_mark, end_mark);
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_block_entry: produce the BLOCK-ENTRY token. */
function yaml_parser_fetch_block_entry(parser: YamlParser): boolean {
  // Check if the scanner is in the block context.
  if (parser.flow_level === 0) {
    // Check if we are allowed to start a new entry.
    if (!parser.simple_key_allowed) {
      return yaml_parser_set_scanner_error(parser, '', parser.mark,
        'block sequence entries are not allowed in this context');
    }
    // Add the BLOCK-SEQUENCE-START token if needed.
    if (!yaml_parser_roll_indent(parser, parser.mark.column, -1, yaml_BLOCK_SEQUENCE_START_TOKEN, parser.mark)) return false;
  } else {
    // It is an error for the '-' indicator to occur in the flow context,
    // but we let the Parser detect and report about it because the Parser
    // is able to point to the context.
  }

  // Reset any potential simple keys on the current flow level.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  // Simple keys are allowed after '-'.
  parser.simple_key_allowed = true;

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the BLOCK-ENTRY token and append it to the queue.
  const token = newToken(yaml_BLOCK_ENTRY_TOKEN, start_mark, end_mark);
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_key: produce the KEY token. */
function yaml_parser_fetch_key(parser: YamlParser): boolean {
  // In the block context, additional checks are required.
  if (parser.flow_level === 0) {
    // Check if we are allowed to start a new key (not nessesary simple).
    if (!parser.simple_key_allowed) {
      return yaml_parser_set_scanner_error(parser, '', parser.mark,
        'mapping keys are not allowed in this context');
    }
    // Add the BLOCK-MAPPING-START token if needed.
    if (!yaml_parser_roll_indent(parser, parser.mark.column, -1, yaml_BLOCK_MAPPING_START_TOKEN, parser.mark)) return false;
  }

  // Reset any potential simple keys on the current flow level.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  // Simple keys are allowed after '?' in the block context.
  parser.simple_key_allowed = parser.flow_level === 0;

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the KEY token and append it to the queue.
  const token = newToken(yaml_KEY_TOKEN, start_mark, end_mark);
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_value: produce the VALUE token. */
function yaml_parser_fetch_value(parser: YamlParser): boolean {
  const simple_key = idx(parser.simple_keys, parser.simple_keys.length - 1);

  // Have we found a simple key?
  const [valid, ok] = yaml_simple_key_is_valid(parser, simple_key);
  if (!ok) {
    return false;
  } else if (valid) {
    // Create the KEY token and insert it into the queue.
    const token = newToken(yaml_KEY_TOKEN, simple_key.mark, simple_key.mark);
    yaml_insert_token(parser, simple_key.token_number - parser.tokens_parsed, token);

    // In the block context, we may need to add the BLOCK-MAPPING-START token.
    if (!yaml_parser_roll_indent(parser, simple_key.mark.column, simple_key.token_number,
      yaml_BLOCK_MAPPING_START_TOKEN, simple_key.mark)) {
      return false;
    }

    // Remove the simple key.
    simple_key.possible = false;
    parser.simple_keys_by_tok.delete(simple_key.token_number);

    // A simple key cannot follow another simple key.
    parser.simple_key_allowed = false;
  } else {
    // The ':' indicator follows a complex key.

    // In the block context, extra checks are required.
    if (parser.flow_level === 0) {
      // Check if we are allowed to start a complex value.
      if (!parser.simple_key_allowed) {
        return yaml_parser_set_scanner_error(parser, '', parser.mark,
          'mapping values are not allowed in this context');
      }

      // Add the BLOCK-MAPPING-START token if needed.
      if (!yaml_parser_roll_indent(parser, parser.mark.column, -1, yaml_BLOCK_MAPPING_START_TOKEN, parser.mark)) return false;
    }

    // Simple keys after ':' are allowed in the block context.
    parser.simple_key_allowed = parser.flow_level === 0;
  }

  // Consume the token.
  const start_mark = parser.mark;
  skip(parser);
  const end_mark = parser.mark;

  // Create the VALUE token and append it to the queue.
  const token = newToken(yaml_VALUE_TOKEN, start_mark, end_mark);
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_anchor: produce the ALIAS or ANCHOR token. */
function yaml_parser_fetch_anchor(parser: YamlParser, typ: number): boolean {
  // An anchor or an alias could be a simple key.
  if (!yaml_parser_save_simple_key(parser)) return false;

  // A simple key cannot follow an anchor or an alias.
  parser.simple_key_allowed = false;

  // Create the ALIAS or ANCHOR token and append it to the queue.
  const token = yaml_parser_scan_anchor(parser, typ);
  if (token === null) return false;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_tag: produce the TAG token. */
function yaml_parser_fetch_tag(parser: YamlParser): boolean {
  // A tag could be a simple key.
  if (!yaml_parser_save_simple_key(parser)) return false;

  // A simple key cannot follow a tag.
  parser.simple_key_allowed = false;

  // Create the TAG token and append it to the queue.
  const token = yaml_parser_scan_tag(parser);
  if (token === null) return false;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_block_scalar: produce the SCALAR(...,literal) or SCALAR(...,folded) tokens. */
function yaml_parser_fetch_block_scalar(parser: YamlParser, literal: boolean): boolean {
  // Remove any potential simple keys.
  if (!yaml_parser_remove_simple_key(parser)) return false;

  // A simple key may follow a block scalar.
  parser.simple_key_allowed = true;

  // Create the SCALAR token and append it to the queue.
  const token = yaml_parser_scan_block_scalar(parser, literal);
  if (token === null) return false;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_flow_scalar: produce the SCALAR(...,single-quoted) or SCALAR(...,double-quoted) tokens. */
function yaml_parser_fetch_flow_scalar(parser: YamlParser, single: boolean): boolean {
  // A plain scalar could be a simple key.
  if (!yaml_parser_save_simple_key(parser)) return false;

  // A simple key cannot follow a flow scalar.
  parser.simple_key_allowed = false;

  // Create the SCALAR token and append it to the queue.
  const token = yaml_parser_scan_flow_scalar(parser, single);
  if (token === null) return false;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_fetch_plain_scalar: produce the SCALAR(...,plain) token. */
function yaml_parser_fetch_plain_scalar(parser: YamlParser): boolean {
  // A plain scalar could be a simple key.
  if (!yaml_parser_save_simple_key(parser)) return false;

  // A simple key cannot follow a flow scalar.
  parser.simple_key_allowed = false;

  // Create the SCALAR token and append it to the queue.
  const token = yaml_parser_scan_plain_scalar(parser);
  if (token === null) return false;
  yaml_insert_token(parser, -1, token);
  return true;
}

/** yaml_parser_scan_to_next_token: eat whitespaces and comments until the next token is found. */
function yaml_parser_scan_to_next_token(parser: YamlParser): boolean {
  const scan_mark = parser.mark;

  // Until the next token is not found.
  for (;;) {
    // Allow the BOM mark to start a line.
    if (!cache(parser, 1)) return false;
    if (parser.mark.column === 0 && is_bom(parser.buffer, parser.buffer_pos)) skip(parser);

    // Eat whitespaces.
    // Tabs are allowed:
    //  - in the flow context
    //  - in the block context, but not at the beginning of the line or
    //  after '-', '?', or ':' (complex value).
    if (!cache(parser, 1)) return false;

    while (B(parser) === 0x20 || ((parser.flow_level > 0 || !parser.simple_key_allowed) && B(parser) === 0x09)) {
      skip(parser);
      if (!cache(parser, 1)) return false;
    }

    // Check if we just had a line comment under a sequence entry that
    // looks more like a header to the following content. Similar to this:
    //
    // - # The comment
    //   - Some data
    //
    // If so, transform the line comment to a head comment and reposition.
    if (parser.comments.length > 0 && parser.tokens_len > 1) {
      const tokenA = parser.tokens[parser.tokens_len - 2]!;
      const tokenB = parser.tokens[parser.tokens_len - 1]!;
      const comment = parser.comments[parser.comments.length - 1]!;
      if (tokenA.typ === yaml_BLOCK_SEQUENCE_START_TOKEN && tokenB.typ === yaml_BLOCK_ENTRY_TOKEN &&
        comment.line !== null && comment.line.length > 0 && !is_break(parser.buffer, parser.buffer_pos)) {
        // If it was in the prior line, reposition so it becomes a
        // header of the follow up token. Otherwise, keep it in place
        // so it becomes a header of the former.
        comment.head = comment.line;
        comment.line = null;
        if (comment.start_mark.line === parser.mark.line - 1) comment.token_mark = parser.mark;
      }
    }

    // Eat a comment until a line break.
    if (B(parser) === 0x23 /* # */) {
      if (!yaml_parser_scan_comments(parser, scan_mark)) return false;
    }

    // If it is a line break, eat it.
    if (is_break(parser.buffer, parser.buffer_pos)) {
      if (!cache(parser, 2)) return false;
      skip_line(parser);

      // In the block context, a new line may start a simple key.
      if (parser.flow_level === 0) parser.simple_key_allowed = true;
    } else {
      break; // We have found a token.
    }
  }
  return true;
}

/**
 * yaml_parser_scan_directive: scan a YAML-DIRECTIVE or TAG-DIRECTIVE token.
 *
 * Scope:
 *      %YAML    1.1    # a comment \n
 *      ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
 *      %TAG    !yaml!  tag:yaml.org,2002:  \n
 *      ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
 */
function yaml_parser_scan_directive(parser: YamlParser): Token | null {
  // Eat '%'.
  const start_mark = parser.mark;
  skip(parser);

  // Scan the directive name.
  const name = yaml_parser_scan_directive_name(parser, start_mark);
  if (name === null) return null;

  let token: Token;
  // Is it a YAML directive?
  if (bytesEqual(name, YAML)) {
    // Scan the VERSION directive value.
    const version = yaml_parser_scan_version_directive_value(parser, start_mark);
    if (version === null) return null;
    const end_mark = parser.mark;

    // Create a VERSION-DIRECTIVE token.
    token = newToken(yaml_VERSION_DIRECTIVE_TOKEN, start_mark, end_mark);
    token.major = version[0];
    token.minor = version[1];

    // Is it a TAG directive?
  } else if (bytesEqual(name, TAG)) {
    // Scan the TAG directive value.
    const hp = yaml_parser_scan_tag_directive_value(parser, start_mark);
    if (hp === null) return null;
    const end_mark = parser.mark;

    // Create a TAG-DIRECTIVE token.
    token = newToken(yaml_TAG_DIRECTIVE_TOKEN, start_mark, end_mark);
    token.value = hp[0];
    token.prefix = hp[1];

    // Unknown directive.
  } else {
    yaml_parser_set_scanner_error(parser, 'while scanning a directive', start_mark, 'found unknown directive name');
    return null;
  }

  // Eat the rest of the line including any comments.
  if (!cache(parser, 1)) return null;

  while (is_blank(parser.buffer, parser.buffer_pos)) {
    skip(parser);
    if (!cache(parser, 1)) return null;
  }

  if (B(parser) === 0x23 /* # */) {
    // [Go] Discard this inline comment for the time being.
    while (!is_breakz(parser.buffer, parser.buffer_pos)) {
      skip(parser);
      if (!cache(parser, 1)) return null;
    }
  }

  // Check if we are at the end of the line.
  if (!is_breakz(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a directive', start_mark,
      'did not find expected comment or line break');
    return null;
  }

  // Eat a line break.
  if (is_break(parser.buffer, parser.buffer_pos)) {
    if (!cache(parser, 2)) return null;
    skip_line(parser);
  }

  return token;
}

/** yaml_parser_scan_directive_name */
function yaml_parser_scan_directive_name(parser: YamlParser, start_mark: Mark): Bytes | null {
  // Consume the directive name.
  if (!cache(parser, 1)) return null;

  let s: Bytes | null = null;
  while (is_alpha(parser.buffer, parser.buffer_pos)) {
    s = read(parser, s);
    if (!cache(parser, 1)) return null;
  }

  // Check if the name is empty.
  if (s === null || s.length === 0) {
    yaml_parser_set_scanner_error(parser, 'while scanning a directive', start_mark,
      'could not find expected directive name');
    return null;
  }

  // Check for an blank character after the name.
  if (!is_blankz(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a directive', start_mark,
      'found unexpected non-alphabetical character');
    return null;
  }
  return s;
}

/** yaml_parser_scan_version_directive_value: [major, minor] */
function yaml_parser_scan_version_directive_value(parser: YamlParser, start_mark: Mark): [number, number] | null {
  // Eat whitespaces.
  if (!cache(parser, 1)) return null;
  while (is_blank(parser.buffer, parser.buffer_pos)) {
    skip(parser);
    if (!cache(parser, 1)) return null;
  }

  // Consume the major version number.
  const major = yaml_parser_scan_version_directive_number(parser, start_mark);
  if (major === null) return null;

  // Eat '.'.
  if (B(parser) !== 0x2e) {
    yaml_parser_set_scanner_error(parser, 'while scanning a %YAML directive', start_mark,
      "did not find expected digit or '.' character");
    return null;
  }

  skip(parser);

  // Consume the minor version number.
  const minor = yaml_parser_scan_version_directive_number(parser, start_mark);
  if (minor === null) return null;
  return [major, minor];
}

const max_number_length = 2;

/** yaml_parser_scan_version_directive_number */
function yaml_parser_scan_version_directive_number(parser: YamlParser, start_mark: Mark): number | null {
  // Repeat while the next character is digit.
  if (!cache(parser, 1)) return null;
  let value = 0;
  let length = 0;
  while (is_digit(parser.buffer, parser.buffer_pos)) {
    // Check if the number is too long.
    length++;
    if (length > max_number_length) {
      yaml_parser_set_scanner_error(parser, 'while scanning a %YAML directive', start_mark,
        'found extremely long version number');
      return null;
    }
    value = value * 10 + as_digit(parser.buffer, parser.buffer_pos);
    skip(parser);
    if (!cache(parser, 1)) return null;
  }

  // Check if the number was present.
  if (length === 0) {
    yaml_parser_set_scanner_error(parser, 'while scanning a %YAML directive', start_mark,
      'did not find expected version number');
    return null;
  }
  return value;
}

/** yaml_parser_scan_tag_directive_value: [handle, prefix] */
function yaml_parser_scan_tag_directive_value(parser: YamlParser, start_mark: Mark): [Bytes, Bytes] | null {
  // Eat whitespaces.
  if (!cache(parser, 1)) return null;

  while (is_blank(parser.buffer, parser.buffer_pos)) {
    skip(parser);
    if (!cache(parser, 1)) return null;
  }

  // Scan a handle.
  const handle_value = yaml_parser_scan_tag_handle(parser, true, start_mark);
  if (handle_value === null) return null;

  // Expect a whitespace.
  if (!cache(parser, 1)) return null;
  if (!is_blank(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a %TAG directive', start_mark,
      'did not find expected whitespace');
    return null;
  }

  // Eat whitespaces.
  while (is_blank(parser.buffer, parser.buffer_pos)) {
    skip(parser);
    if (!cache(parser, 1)) return null;
  }

  // Scan a prefix.
  const prefix_value = yaml_parser_scan_tag_uri(parser, true, null, start_mark);
  if (prefix_value === null) return null;

  // Expect a whitespace or line break.
  if (!cache(parser, 1)) return null;
  if (!is_blankz(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a %TAG directive', start_mark,
      'did not find expected whitespace or line break');
    return null;
  }
  return [handle_value, prefix_value];
}

/** yaml_parser_scan_anchor */
function yaml_parser_scan_anchor(parser: YamlParser, typ: number): Token | null {
  let s: Bytes | null = null;

  // Eat the indicator character.
  const start_mark = parser.mark;
  skip(parser);

  // Consume the value.
  if (!cache(parser, 1)) return null;

  while (is_alpha(parser.buffer, parser.buffer_pos)) {
    s = read(parser, s);
    if (!cache(parser, 1)) return null;
  }

  const end_mark = parser.mark;

  /*
   * Check if length of the anchor is greater than 0 and it is followed by
   * a whitespace character or one of the indicators:
   *
   *      '?', ':', ',', ']', '}', '%', '@', '`'.
   */
  if (s === null || s.length === 0 ||
    !(is_blankz(parser.buffer, parser.buffer_pos) || B(parser) === 0x3f || B(parser) === 0x3a || B(parser) === 0x2c ||
      B(parser) === 0x5d || B(parser) === 0x7d || B(parser) === 0x25 || B(parser) === 0x40 || B(parser) === 0x60)) {
    let context = 'while scanning an alias';
    if (typ === yaml_ANCHOR_TOKEN) context = 'while scanning an anchor';
    yaml_parser_set_scanner_error(parser, context, start_mark, 'did not find expected alphabetic or numeric character');
    return null;
  }

  // Create a token.
  const token = newToken(typ, start_mark, end_mark);
  token.value = s;
  return token;
}

/** yaml_parser_scan_tag: scan a TAG token. */
function yaml_parser_scan_tag(parser: YamlParser): Token | null {
  let handle: Bytes | null = null;
  let suffix: Bytes | null = null;

  const start_mark = parser.mark;

  // Check if the tag is in the canonical form.
  if (!cache(parser, 2)) return null;

  if (B(parser, 1) === 0x3c /* < */) {
    // Keep the handle as ''

    // Eat '!<'
    skip(parser);
    skip(parser);

    // Consume the tag value.
    suffix = yaml_parser_scan_tag_uri(parser, false, null, start_mark);
    if (suffix === null) return null;

    // Check for '>' and eat it.
    if (B(parser) !== 0x3e /* > */) {
      yaml_parser_set_scanner_error(parser, 'while scanning a tag', start_mark, "did not find the expected '>'");
      return null;
    }

    skip(parser);
  } else {
    // The tag has either the '!suffix' or the '!handle!suffix' form.

    // First, try to scan a handle.
    handle = yaml_parser_scan_tag_handle(parser, false, start_mark);
    if (handle === null) return null;

    // Check if it is, indeed, handle.
    if (idx(handle, 0) === 0x21 && handle.length > 1 && handle[handle.length - 1] === 0x21) {
      // Scan the suffix now.
      suffix = yaml_parser_scan_tag_uri(parser, false, null, start_mark);
      if (suffix === null) return null;
    } else {
      // It wasn't a handle after all.  Scan the rest of the tag.
      suffix = yaml_parser_scan_tag_uri(parser, false, handle, start_mark);
      if (suffix === null) return null;

      // Set the handle to '!'.
      handle = [0x21];

      // A special case: the '!' tag.  Set the handle to '' and the
      // suffix to '!'.
      if (suffix.length === 0) {
        const t = handle;
        handle = suffix;
        suffix = t;
      }
    }
  }

  // Check the character which ends the tag.
  if (!cache(parser, 1)) return null;
  if (!is_blankz(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a tag', start_mark, 'did not find expected whitespace or line break');
    return null;
  }

  const end_mark = parser.mark;

  // Create a token.
  const token = newToken(yaml_TAG_TOKEN, start_mark, end_mark);
  token.value = handle;
  token.suffix = suffix;
  return token;
}

/** yaml_parser_scan_tag_handle: scan a tag handle. */
function yaml_parser_scan_tag_handle(parser: YamlParser, directive: boolean, start_mark: Mark): Bytes | null {
  // Check the initial '!' character.
  if (!cache(parser, 1)) return null;
  if (B(parser) !== 0x21) {
    yaml_parser_set_scanner_tag_error(parser, directive, start_mark, "did not find expected '!'");
    return null;
  }

  let s: Bytes | null = null;

  // Copy the '!' character.
  s = read(parser, s);

  // Copy all subsequent alphabetical and numerical characters.
  if (!cache(parser, 1)) return null;
  while (is_alpha(parser.buffer, parser.buffer_pos)) {
    s = read(parser, s);
    if (!cache(parser, 1)) return null;
  }

  // Check if the trailing character is '!' and copy it.
  if (B(parser) === 0x21) {
    s = read(parser, s);
  } else {
    // It's either the '!' tag or not really a tag handle.  If it's a %TAG
    // directive, it's an error.  If it's a tag token, it must be a part of URI.
    if (directive && !(s.length === 1 && s[0] === 0x21)) {
      yaml_parser_set_scanner_tag_error(parser, directive, start_mark, "did not find expected '!'");
      return null;
    }
  }
  return s;
}

/** yaml_parser_scan_tag_uri: scan a tag. */
function yaml_parser_scan_tag_uri(parser: YamlParser, directive: boolean, head: Bytes | null, start_mark: Mark): Bytes | null {
  let s: Bytes | null = null;
  let hasTag = head !== null && head.length > 0;

  // Copy the head if needed.
  //
  // Note that we don't copy the leading '!' character.
  if (head !== null && head.length > 1) s = head.slice(1);

  // Scan the tag.
  if (!cache(parser, 1)) return null;

  // The set of characters that may appear in URI is as follows:
  //
  //      '0'-'9', 'A'-'Z', 'a'-'z', '_', '-', ';', '/', '?', ':', '@', '&',
  //      '=', '+', '$', ',', '.', '!', '~', '*', '\'', '(', ')', '[', ']',
  //      '%'.
  // [Go] TODO Convert this into more reasonable logic.
  for (;;) {
    const c = B(parser);
    if (!(is_alpha(parser.buffer, parser.buffer_pos) || c === 0x3b || c === 0x2f || c === 0x3f || c === 0x3a ||
      c === 0x40 || c === 0x26 || c === 0x3d || c === 0x2b || c === 0x24 || c === 0x2c || c === 0x2e || c === 0x21 ||
      c === 0x7e || c === 0x2a || c === 0x27 || c === 0x28 || c === 0x29 || c === 0x5b || c === 0x5d || c === 0x25)) {
      break;
    }
    // Check if it is a URI-escape sequence.
    if (c === 0x25 /* % */) {
      if (s === null) s = [];
      if (!yaml_parser_scan_uri_escapes(parser, directive, start_mark, s)) return null;
    } else {
      s = read(parser, s);
    }
    if (!cache(parser, 1)) return null;
    hasTag = true;
  }

  if (!hasTag) {
    yaml_parser_set_scanner_tag_error(parser, directive, start_mark, 'did not find expected tag URI');
    return null;
  }
  return s ?? [];
}

/** yaml_parser_scan_uri_escapes: decode an URI-escape sequence corresponding to a single UTF-8 character. */
function yaml_parser_scan_uri_escapes(parser: YamlParser, directive: boolean, start_mark: Mark, s: Bytes): boolean {
  // Decode the required number of characters.
  let w = 1024;
  while (w > 0) {
    // Check for a URI-escaped octet.
    if (!cache(parser, 3)) return false;

    if (!(B(parser) === 0x25 && is_hex(parser.buffer, parser.buffer_pos + 1) && is_hex(parser.buffer, parser.buffer_pos + 2))) {
      return yaml_parser_set_scanner_tag_error(parser, directive, start_mark, 'did not find URI escaped octet');
    }

    // Get the octet.
    const octet = ((as_hex(parser.buffer, parser.buffer_pos + 1) << 4) + as_hex(parser.buffer, parser.buffer_pos + 2)) & 0xff;

    // If it is the leading octet, determine the length of the UTF-8 sequence.
    if (w === 1024) {
      w = width(octet);
      if (w === 0) {
        return yaml_parser_set_scanner_tag_error(parser, directive, start_mark, 'found an incorrect leading UTF-8 octet');
      }
    } else {
      // Check if the trailing octet is correct.
      if ((octet & 0xc0) !== 0x80) {
        return yaml_parser_set_scanner_tag_error(parser, directive, start_mark, 'found an incorrect trailing UTF-8 octet');
      }
    }

    // Copy the octet and move the pointers.
    s.push(octet);
    skip(parser);
    skip(parser);
    skip(parser);
    w--;
  }
  return true;
}

/** yaml_parser_scan_block_scalar: scan a block scalar. */
function yaml_parser_scan_block_scalar(parser: YamlParser, literal: boolean): Token | null {
  // Eat the indicator '|' or '>'.
  const start_mark = parser.mark;
  skip(parser);

  // Scan the additional block scalar indicators.
  if (!cache(parser, 1)) return null;

  // Check for a chomping indicator.
  let chomping = 0;
  let increment = 0;
  if (B(parser) === 0x2b || B(parser) === 0x2d) {
    // Set the chomping method and eat the indicator.
    if (B(parser) === 0x2b) chomping = +1;
    else chomping = -1;
    skip(parser);

    // Check for an indentation indicator.
    if (!cache(parser, 1)) return null;
    if (is_digit(parser.buffer, parser.buffer_pos)) {
      // Check that the indentation is greater than 0.
      if (B(parser) === 0x30) {
        yaml_parser_set_scanner_error(parser, 'while scanning a block scalar', start_mark,
          'found an indentation indicator equal to 0');
        return null;
      }

      // Get the indentation level and eat the indicator.
      increment = as_digit(parser.buffer, parser.buffer_pos);
      skip(parser);
    }
  } else if (is_digit(parser.buffer, parser.buffer_pos)) {
    // Do the same as above, but in the opposite order.

    if (B(parser) === 0x30) {
      yaml_parser_set_scanner_error(parser, 'while scanning a block scalar', start_mark,
        'found an indentation indicator equal to 0');
      return null;
    }
    increment = as_digit(parser.buffer, parser.buffer_pos);
    skip(parser);

    if (!cache(parser, 1)) return null;
    if (B(parser) === 0x2b || B(parser) === 0x2d) {
      if (B(parser) === 0x2b) chomping = +1;
      else chomping = -1;
      skip(parser);
    }
  }

  // Eat whitespaces and comments to the end of the line.
  if (!cache(parser, 1)) return null;
  while (is_blank(parser.buffer, parser.buffer_pos)) {
    skip(parser);
    if (!cache(parser, 1)) return null;
  }
  if (B(parser) === 0x23 /* # */) {
    if (!yaml_parser_scan_line_comment(parser, start_mark)) return null;
    while (!is_breakz(parser.buffer, parser.buffer_pos)) {
      skip(parser);
      if (!cache(parser, 1)) return null;
    }
  }

  // Check if we are at the end of the line.
  if (!is_breakz(parser.buffer, parser.buffer_pos)) {
    yaml_parser_set_scanner_error(parser, 'while scanning a block scalar', start_mark,
      'did not find expected comment or line break');
    return null;
  }

  // Eat a line break.
  if (is_break(parser.buffer, parser.buffer_pos)) {
    if (!cache(parser, 2)) return null;
    skip_line(parser);
  }

  const st: BlockState = { indent: 0, breaks: null, end_mark: parser.mark };

  // Set the indentation level if it was specified.
  if (increment > 0) {
    if (parser.indent >= 0) st.indent = parser.indent + increment;
    else st.indent = increment;
  }

  // Scan the leading line breaks and determine the indentation level if needed.
  let s: Bytes | null = null;
  let leading_break: Bytes | null = null;
  if (!yaml_parser_scan_block_scalar_breaks(parser, st, start_mark)) return null;

  // Scan the block scalar content.
  if (!cache(parser, 1)) return null;

  let leading_blank = false;
  let trailing_blank = false;
  while (parser.mark.column === st.indent && !is_z(parser.buffer, parser.buffer_pos)) {
    // We are at the beginning of a non-empty line.

    // Is it a trailing whitespace?
    trailing_blank = is_blank(parser.buffer, parser.buffer_pos);

    // Check if we need to fold the leading line break.
    if (!literal && !leading_blank && !trailing_blank && leading_break !== null && leading_break.length > 0 && leading_break[0] === 0x0a) {
      // Do we need to join the lines by space?
      if (st.breaks === null || st.breaks.length === 0) s = appendBytes(s, [0x20]);
    } else {
      s = appendBytes(s, leading_break);
    }
    leading_break = leading_break === null ? null : [];

    // Append the remaining line breaks.
    s = appendBytes(s, st.breaks);
    st.breaks = st.breaks === null ? null : [];

    // Is it a leading whitespace?
    leading_blank = is_blank(parser.buffer, parser.buffer_pos);

    // Consume the current line.
    while (!is_breakz(parser.buffer, parser.buffer_pos)) {
      s = read(parser, s);
      if (!cache(parser, 1)) return null;
    }

    // Consume the line break.
    if (!cache(parser, 2)) return null;

    leading_break = read_line(parser, leading_break);

    // Eat the following indentation spaces and line breaks.
    if (!yaml_parser_scan_block_scalar_breaks(parser, st, start_mark)) return null;
  }

  // Chomp the tail.
  if (chomping !== -1) s = appendBytes(s, leading_break);
  if (chomping === 1) s = appendBytes(s, st.breaks);

  // Create a token.
  const token = newToken(yaml_SCALAR_TOKEN, start_mark, st.end_mark);
  token.value = s;
  token.style = yaml_LITERAL_SCALAR_STYLE;
  if (!literal) token.style = yaml_FOLDED_SCALAR_STYLE;
  return token;
}

/** The *indent, *breaks and *end_mark out-parameters of yaml_parser_scan_block_scalar_breaks. */
interface BlockState {
  indent: number;
  breaks: Bytes | null;
  end_mark: Mark;
}

/**
 * yaml_parser_scan_block_scalar_breaks: scan indentation spaces and line
 * breaks for a block scalar.  Determine the indentation level if needed.
 */
function yaml_parser_scan_block_scalar_breaks(parser: YamlParser, st: BlockState, start_mark: Mark): boolean {
  st.end_mark = parser.mark;

  // Eat the indentation spaces and line breaks.
  let max_indent = 0;
  for (;;) {
    // Eat the indentation spaces.
    if (!cache(parser, 1)) return false;
    while ((st.indent === 0 || parser.mark.column < st.indent) && is_space(parser.buffer, parser.buffer_pos)) {
      skip(parser);
      if (!cache(parser, 1)) return false;
    }
    if (parser.mark.column > max_indent) max_indent = parser.mark.column;

    // Check for a tab character messing the indentation.
    if ((st.indent === 0 || parser.mark.column < st.indent) && is_tab(parser.buffer, parser.buffer_pos)) {
      return yaml_parser_set_scanner_error(parser, 'while scanning a block scalar', start_mark,
        'found a tab character where an indentation space is expected');
    }

    // Have we found a non-empty line?
    if (!is_break(parser.buffer, parser.buffer_pos)) break;

    // Consume the line break.
    if (!cache(parser, 2)) return false;
    // [Go] Should really be returning breaks instead.
    st.breaks = read_line(parser, st.breaks);
    st.end_mark = parser.mark;
  }

  // Determine the indentation level if needed.
  if (st.indent === 0) {
    st.indent = max_indent;
    if (st.indent < parser.indent + 1) st.indent = parser.indent + 1;
    if (st.indent < 1) st.indent = 1;
  }
  return true;
}

/** yaml_parser_scan_flow_scalar: scan a quoted scalar. */
function yaml_parser_scan_flow_scalar(parser: YamlParser, single: boolean): Token | null {
  // Eat the left quote.
  const start_mark = parser.mark;
  skip(parser);

  // Consume the content of the quoted scalar.
  let s: Bytes | null = null;
  let leading_break: Bytes | null = null;
  let trailing_breaks: Bytes | null = null;
  let whitespaces: Bytes | null = null;
  for (;;) {
    // Check that there are no document indicators at the beginning of the line.
    if (!cache(parser, 4)) return null;

    if (parser.mark.column === 0 &&
      ((B(parser, 0) === 0x2d && B(parser, 1) === 0x2d && B(parser, 2) === 0x2d) ||
        (B(parser, 0) === 0x2e && B(parser, 1) === 0x2e && B(parser, 2) === 0x2e)) &&
      is_blankz(parser.buffer, parser.buffer_pos + 3)) {
      yaml_parser_set_scanner_error(parser, 'while scanning a quoted scalar', start_mark, 'found unexpected document indicator');
      return null;
    }

    // Check for EOF.
    if (is_z(parser.buffer, parser.buffer_pos)) {
      yaml_parser_set_scanner_error(parser, 'while scanning a quoted scalar', start_mark, 'found unexpected end of stream');
      return null;
    }

    // Consume non-blank characters.
    let leading_blanks = false;
    while (!is_blankz(parser.buffer, parser.buffer_pos)) {
      if (single && B(parser) === 0x27 && B(parser, 1) === 0x27) {
        // Is is an escaped single quote.
        s = appendBytes(s, [0x27]);
        skip(parser);
        skip(parser);
      } else if (single && B(parser) === 0x27) {
        // It is a right single quote.
        break;
      } else if (!single && B(parser) === 0x22) {
        // It is a right double quote.
        break;
      } else if (!single && B(parser) === 0x5c && is_break(parser.buffer, parser.buffer_pos + 1)) {
        // It is an escaped line break.
        if (!cache(parser, 3)) return null;
        skip(parser);
        skip_line(parser);
        leading_blanks = true;
        break;
      } else if (!single && B(parser) === 0x5c) {
        // It is an escape sequence.
        let code_length = 0;

        // Check the escape character.
        switch (B(parser, 1)) {
          case 0x30: s = appendBytes(s, [0x00]); break; // '0'
          case 0x61: s = appendBytes(s, [0x07]); break; // 'a'
          case 0x62: s = appendBytes(s, [0x08]); break; // 'b'
          case 0x74: case 0x09: s = appendBytes(s, [0x09]); break; // 't', '\t'
          case 0x6e: s = appendBytes(s, [0x0a]); break; // 'n'
          case 0x76: s = appendBytes(s, [0x0b]); break; // 'v'
          case 0x66: s = appendBytes(s, [0x0c]); break; // 'f'
          case 0x72: s = appendBytes(s, [0x0d]); break; // 'r'
          case 0x65: s = appendBytes(s, [0x1b]); break; // 'e'
          case 0x20: s = appendBytes(s, [0x20]); break; // ' '
          case 0x22: s = appendBytes(s, [0x22]); break; // '"'
          case 0x27: s = appendBytes(s, [0x27]); break; // '\''
          case 0x5c: s = appendBytes(s, [0x5c]); break; // '\\'
          case 0x4e: s = appendBytes(s, [0xc2, 0x85]); break; // 'N': NEL (#x85)
          case 0x5f: s = appendBytes(s, [0xc2, 0xa0]); break; // '_': #xA0
          case 0x4c: s = appendBytes(s, [0xe2, 0x80, 0xa8]); break; // 'L': LS (#x2028)
          case 0x50: s = appendBytes(s, [0xe2, 0x80, 0xa9]); break; // 'P': PS (#x2029)
          case 0x78: code_length = 2; break; // 'x'
          case 0x75: code_length = 4; break; // 'u'
          case 0x55: code_length = 8; break; // 'U'
          default:
            yaml_parser_set_scanner_error(parser, 'while parsing a quoted scalar', start_mark, 'found unknown escape character');
            return null;
        }

        skip(parser);
        skip(parser);

        // Consume an arbitrary escape code.
        if (code_length > 0) {
          let value = 0;

          // Scan the character value.
          if (!cache(parser, code_length)) return null;
          for (let k = 0; k < code_length; k++) {
            if (!is_hex(parser.buffer, parser.buffer_pos + k)) {
              yaml_parser_set_scanner_error(parser, 'while parsing a quoted scalar', start_mark,
                'did not find expected hexdecimal number');
              return null;
            }
            value = value * 16 + as_hex(parser.buffer, parser.buffer_pos + k);
          }

          // Check the value and write the character.
          if ((value >= 0xd800 && value <= 0xdfff) || value > 0x10ffff) {
            yaml_parser_set_scanner_error(parser, 'while parsing a quoted scalar', start_mark,
              'found invalid Unicode character escape code');
            return null;
          }
          if (value <= 0x7f) {
            s = appendBytes(s, [value]);
          } else if (value <= 0x7ff) {
            s = appendBytes(s, [0xc0 + (value >> 6), 0x80 + (value & 0x3f)]);
          } else if (value <= 0xffff) {
            s = appendBytes(s, [0xe0 + (value >> 12), 0x80 + ((value >> 6) & 0x3f), 0x80 + (value & 0x3f)]);
          } else {
            s = appendBytes(s, [0xf0 + (value >> 18), 0x80 + ((value >> 12) & 0x3f), 0x80 + ((value >> 6) & 0x3f), 0x80 + (value & 0x3f)]);
          }

          // Advance the pointer.
          for (let k = 0; k < code_length; k++) skip(parser);
        }
      } else {
        // It is a non-escaped non-blank character.
        s = read(parser, s);
      }
      if (!cache(parser, 2)) return null;
    }

    if (!cache(parser, 1)) return null;

    // Check if we are at the end of the scalar.
    if (single) {
      if (B(parser) === 0x27) break;
    } else {
      if (B(parser) === 0x22) break;
    }

    // Consume blank characters.
    while (is_blank(parser.buffer, parser.buffer_pos) || is_break(parser.buffer, parser.buffer_pos)) {
      if (is_blank(parser.buffer, parser.buffer_pos)) {
        // Consume a space or a tab character.
        if (!leading_blanks) whitespaces = read(parser, whitespaces);
        else skip(parser);
      } else {
        if (!cache(parser, 2)) return null;

        // Check if it is a first line break.
        if (!leading_blanks) {
          whitespaces = whitespaces === null ? null : [];
          leading_break = read_line(parser, leading_break);
          leading_blanks = true;
        } else {
          trailing_breaks = read_line(parser, trailing_breaks);
        }
      }
      if (!cache(parser, 1)) return null;
    }

    // Join the whitespaces or fold line breaks.
    if (leading_blanks) {
      // Do we need to fold line breaks?
      if (leading_break !== null && leading_break.length > 0 && leading_break[0] === 0x0a) {
        if (trailing_breaks === null || trailing_breaks.length === 0) s = appendBytes(s, [0x20]);
        else s = appendBytes(s, trailing_breaks);
      } else {
        s = appendBytes(s, leading_break);
        s = appendBytes(s, trailing_breaks);
      }
      trailing_breaks = trailing_breaks === null ? null : [];
      leading_break = leading_break === null ? null : [];
    } else {
      s = appendBytes(s, whitespaces);
      whitespaces = whitespaces === null ? null : [];
    }
  }

  // Eat the right quote.
  skip(parser);
  const end_mark = parser.mark;

  // Create a token.
  const token = newToken(yaml_SCALAR_TOKEN, start_mark, end_mark);
  token.value = s;
  token.style = yaml_SINGLE_QUOTED_SCALAR_STYLE;
  if (!single) token.style = yaml_DOUBLE_QUOTED_SCALAR_STYLE;
  return token;
}

/** yaml_parser_scan_plain_scalar: scan a plain scalar. */
function yaml_parser_scan_plain_scalar(parser: YamlParser): Token | null {
  let s: Bytes | null = null;
  let leading_break: Bytes | null = null;
  let trailing_breaks: Bytes | null = null;
  let whitespaces: Bytes | null = null;
  let leading_blanks = false;
  const indent = parser.indent + 1;

  const start_mark = parser.mark;
  let end_mark = parser.mark;

  // Consume the content of the plain scalar.
  for (;;) {
    // Check for a document indicator.
    if (!cache(parser, 4)) return null;
    if (parser.mark.column === 0 &&
      ((B(parser, 0) === 0x2d && B(parser, 1) === 0x2d && B(parser, 2) === 0x2d) ||
        (B(parser, 0) === 0x2e && B(parser, 1) === 0x2e && B(parser, 2) === 0x2e)) &&
      is_blankz(parser.buffer, parser.buffer_pos + 3)) {
      break;
    }

    // Check for a comment.
    if (B(parser) === 0x23) break;

    // Consume non-blank characters.
    while (!is_blankz(parser.buffer, parser.buffer_pos)) {
      // Check for indicators that may end a plain scalar.
      const c = B(parser);
      if ((c === 0x3a && is_blankz(parser.buffer, parser.buffer_pos + 1)) ||
        (parser.flow_level > 0 && (c === 0x2c || c === 0x3f || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d))) {
        break;
      }

      // Check if we need to join whitespaces and breaks.
      if (leading_blanks || (whitespaces !== null && whitespaces.length > 0)) {
        if (leading_blanks) {
          // Do we need to fold line breaks?
          if (idx(leading_break ?? [], 0) === 0x0a) {
            if (trailing_breaks === null || trailing_breaks.length === 0) s = appendBytes(s, [0x20]);
            else s = appendBytes(s, trailing_breaks);
          } else {
            s = appendBytes(s, leading_break);
            s = appendBytes(s, trailing_breaks);
          }
          trailing_breaks = trailing_breaks === null ? null : [];
          leading_break = leading_break === null ? null : [];
          leading_blanks = false;
        } else {
          s = appendBytes(s, whitespaces);
          whitespaces = whitespaces === null ? null : [];
        }
      }

      // Copy the character.
      s = read(parser, s);

      end_mark = parser.mark;
      if (!cache(parser, 2)) return null;
    }

    // Is it the end?
    if (!(is_blank(parser.buffer, parser.buffer_pos) || is_break(parser.buffer, parser.buffer_pos))) break;

    // Consume blank characters.
    if (!cache(parser, 1)) return null;

    while (is_blank(parser.buffer, parser.buffer_pos) || is_break(parser.buffer, parser.buffer_pos)) {
      if (is_blank(parser.buffer, parser.buffer_pos)) {
        // Check for tab characters that abuse indentation.
        if (leading_blanks && parser.mark.column < indent && is_tab(parser.buffer, parser.buffer_pos)) {
          yaml_parser_set_scanner_error(parser, 'while scanning a plain scalar', start_mark,
            'found a tab character that violates indentation');
          return null;
        }

        // Consume a space or a tab character.
        if (!leading_blanks) whitespaces = read(parser, whitespaces);
        else skip(parser);
      } else {
        if (!cache(parser, 2)) return null;

        // Check if it is a first line break.
        if (!leading_blanks) {
          whitespaces = whitespaces === null ? null : [];
          leading_break = read_line(parser, leading_break);
          leading_blanks = true;
        } else {
          trailing_breaks = read_line(parser, trailing_breaks);
        }
      }
      if (!cache(parser, 1)) return null;
    }

    // Check indentation level.
    if (parser.flow_level === 0 && parser.mark.column < indent) break;
  }

  // Create a token.
  const token = newToken(yaml_SCALAR_TOKEN, start_mark, end_mark);
  token.value = s;
  token.style = yaml_PLAIN_SCALAR_STYLE;

  // Note that we change the 'simple_key_allowed' flag.
  if (leading_blanks) parser.simple_key_allowed = true;
  return token;
}

/** yaml_parser_scan_line_comment */
function yaml_parser_scan_line_comment(parser: YamlParser, token_mark: Mark): boolean {
  if (parser.newlines > 0) return true;

  let start_mark: Mark = ZERO_MARK;
  let text: Bytes | null = null;

  for (let peek = 0; peek < 512; peek++) {
    if (parser.unread < peek + 1 && !yaml_parser_update_buffer(parser, peek + 1)) break;
    if (is_blank(parser.buffer, parser.buffer_pos + peek)) continue;
    if (B(parser, peek) === 0x23) {
      const seen = parser.mark.index + peek;
      for (;;) {
        if (!cache(parser, 1)) return false;
        if (is_breakz(parser.buffer, parser.buffer_pos)) {
          if (parser.mark.index >= seen) break;
          if (!cache(parser, 2)) return false;
          skip_line(parser);
        } else if (parser.mark.index >= seen) {
          if (text === null || text.length === 0) start_mark = parser.mark;
          text = read(parser, text);
        } else {
          skip(parser);
        }
      }
    }
    break;
  }
  if (text !== null && text.length > 0) {
    parser.comments.push({
      scan_mark: ZERO_MARK,
      token_mark,
      start_mark,
      end_mark: ZERO_MARK,
      head: null,
      line: text,
      foot: null,
    });
  }
  return true;
}

/** yaml_parser_scan_comments */
function yaml_parser_scan_comments(parser: YamlParser, scan_mark: Mark): boolean {
  let token = tok(parser, parser.tokens_len - 1);

  if (token.typ === yaml_FLOW_ENTRY_TOKEN && parser.tokens_len > 1) token = parser.tokens[parser.tokens_len - 2]!;

  let token_mark = token.start_mark;
  let start_mark: Mark = ZERO_MARK;
  let next_indent = parser.indent;
  if (next_indent < 0) next_indent = 0;

  let recent_empty = false;
  let first_empty = parser.newlines <= 1;

  let line = parser.mark.line;
  let column = parser.mark.column;

  let text: Bytes | null = null;

  // The foot line is the place where a comment must start to
  // still be considered as a foot of the prior content.
  // If there's some content in the currently parsed line, then
  // the foot is the line below it.
  let foot_line = -1;
  if (scan_mark.line > 0) {
    foot_line = parser.mark.line - parser.newlines + 1;
    if (parser.newlines === 0 && parser.mark.column > 1) foot_line++;
  }

  let peek = 0;
  for (; peek < 512; peek++) {
    if (parser.unread < peek + 1 && !yaml_parser_update_buffer(parser, peek + 1)) break;
    column++;
    if (is_blank(parser.buffer, parser.buffer_pos + peek)) continue;
    const c = B(parser, peek);
    const close_flow = parser.flow_level > 0 && (c === 0x5d || c === 0x7d);
    if (close_flow || is_breakz(parser.buffer, parser.buffer_pos + peek)) {
      // Got line break or terminator.
      if (close_flow || !recent_empty) {
        if (close_flow || first_empty && (start_mark.line === foot_line && token.typ !== yaml_VALUE_TOKEN || start_mark.column - 1 < next_indent)) {
          // This is the first empty line and there were no empty lines before,
          // so this initial part of the comment is a foot of the prior token
          // instead of being a head for the following one. Split it up.
          // Alternatively, this might also be the last comment inside a flow
          // scope, so it must be a footer.
          if (text !== null && text.length > 0) {
            if (start_mark.column - 1 < next_indent) {
              // If dedented it's unrelated to the prior token.
              token_mark = start_mark;
            }
            parser.comments.push({
              scan_mark,
              token_mark,
              start_mark,
              end_mark: mark(parser.mark.index + peek, line, column),
              head: null,
              line: null,
              foot: text,
            });
            scan_mark = mark(parser.mark.index + peek, line, column);
            token_mark = scan_mark;
            text = null;
          }
        } else {
          if (text !== null && text.length > 0 && B(parser, peek) !== 0) text.push(0x0a);
        }
      }
      if (!is_break(parser.buffer, parser.buffer_pos + peek)) break;
      first_empty = false;
      recent_empty = true;
      column = 0;
      line++;
      continue;
    }

    if (text !== null && text.length > 0 && (close_flow || column - 1 < next_indent && column !== start_mark.column)) {
      // The comment at the different indentation is a foot of the
      // preceding data rather than a head of the upcoming one.
      parser.comments.push({
        scan_mark,
        token_mark,
        start_mark,
        end_mark: mark(parser.mark.index + peek, line, column),
        head: null,
        line: null,
        foot: text,
      });
      scan_mark = mark(parser.mark.index + peek, line, column);
      token_mark = scan_mark;
      text = null;
    }

    if (B(parser, peek) !== 0x23) break;

    if (text === null || text.length === 0) {
      start_mark = mark(parser.mark.index + peek, line, column);
    } else {
      text.push(0x0a);
    }

    recent_empty = false;

    // Consume until after the consumed comment line.
    const seen = parser.mark.index + peek;
    for (;;) {
      if (!cache(parser, 1)) return false;
      if (is_breakz(parser.buffer, parser.buffer_pos)) {
        if (parser.mark.index >= seen) break;
        if (!cache(parser, 2)) return false;
        skip_line(parser);
      } else if (parser.mark.index >= seen) {
        text = read(parser, text);
      } else {
        skip(parser);
      }
    }

    peek = 0;
    column = 0;
    line = parser.mark.line;
    next_indent = parser.indent;
    if (next_indent < 0) next_indent = 0;
  }

  if (text !== null && text.length > 0) {
    parser.comments.push({
      scan_mark,
      token_mark: start_mark,
      start_mark,
      end_mark: mark(parser.mark.index + peek - 1, line, column),
      head: text,
      line: null,
      foot: null,
    });
  }
  return true;
}
