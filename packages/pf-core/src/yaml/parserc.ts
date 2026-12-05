// parserc.ts — gopkg.in/yaml.v3 v3.0.1 parserc.go in TS (polyforge#286
// dev.29 B1): the event-producing state machine over the token queue, with
// its comment plumbing (head / line / foot / tail / stem comments), tag
// directive resolution and every parser error. See parserc.go for the
// grammar each function implements.
//
// Ported from parserc.go: Copyright (c) 2011-2019 Canonical Ltd,
// Copyright (c) 2006-2010 Kirill Simonov; MIT license.

import { goPanic, idx } from './errors.ts';
import { yaml_parser_fetch_more_tokens } from './scannerc.ts';
import {
  appendBytes, bytesEqual, goBytes, setEvent, tok, ZERO_MARK, yaml_ALIAS_EVENT, yaml_ALIAS_TOKEN, yaml_ANCHOR_TOKEN,
  yaml_BLOCK_END_TOKEN, yaml_BLOCK_ENTRY_TOKEN, yaml_BLOCK_MAPPING_START_TOKEN, yaml_BLOCK_MAPPING_STYLE,
  yaml_BLOCK_SEQUENCE_START_TOKEN, yaml_BLOCK_SEQUENCE_STYLE, yaml_DOCUMENT_END_EVENT, yaml_DOCUMENT_END_TOKEN,
  yaml_DOCUMENT_START_EVENT, yaml_DOCUMENT_START_TOKEN, yaml_FLOW_ENTRY_TOKEN, yaml_FLOW_MAPPING_END_TOKEN,
  yaml_FLOW_MAPPING_START_TOKEN, yaml_FLOW_MAPPING_STYLE, yaml_FLOW_SEQUENCE_END_TOKEN, yaml_FLOW_SEQUENCE_START_TOKEN,
  yaml_FLOW_SEQUENCE_STYLE, yaml_KEY_TOKEN, yaml_MAPPING_END_EVENT, yaml_MAPPING_START_EVENT, yaml_NO_ERROR,
  yaml_PARSE_BLOCK_MAPPING_FIRST_KEY_STATE, yaml_PARSE_BLOCK_MAPPING_KEY_STATE, yaml_PARSE_BLOCK_MAPPING_VALUE_STATE,
  yaml_PARSE_BLOCK_NODE_OR_INDENTLESS_SEQUENCE_STATE, yaml_PARSE_BLOCK_NODE_STATE,
  yaml_PARSE_BLOCK_SEQUENCE_ENTRY_STATE, yaml_PARSE_BLOCK_SEQUENCE_FIRST_ENTRY_STATE, yaml_PARSE_DOCUMENT_CONTENT_STATE,
  yaml_PARSE_DOCUMENT_END_STATE, yaml_PARSE_DOCUMENT_START_STATE, yaml_PARSE_END_STATE,
  yaml_PARSE_FLOW_MAPPING_EMPTY_VALUE_STATE, yaml_PARSE_FLOW_MAPPING_FIRST_KEY_STATE, yaml_PARSE_FLOW_MAPPING_KEY_STATE,
  yaml_PARSE_FLOW_MAPPING_VALUE_STATE, yaml_PARSE_FLOW_NODE_STATE, yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_END_STATE,
  yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_KEY_STATE, yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_VALUE_STATE,
  yaml_PARSE_FLOW_SEQUENCE_ENTRY_STATE, yaml_PARSE_FLOW_SEQUENCE_FIRST_ENTRY_STATE,
  yaml_PARSE_IMPLICIT_DOCUMENT_START_STATE, yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE, yaml_PARSE_STREAM_START_STATE,
  yaml_PARSER_ERROR, yaml_PLAIN_SCALAR_STYLE, yaml_SCALAR_EVENT, yaml_SCALAR_TOKEN, yaml_SEQUENCE_END_EVENT,
  yaml_SEQUENCE_START_EVENT, yaml_STREAM_END_EVENT, yaml_STREAM_END_TOKEN, yaml_STREAM_START_EVENT,
  yaml_STREAM_START_TOKEN, yaml_TAG_DIRECTIVE_TOKEN, yaml_TAG_TOKEN, yaml_TAIL_COMMENT_EVENT, yaml_VALUE_TOKEN,
  yaml_VERSION_DIRECTIVE_TOKEN, type Bytes, type Event, type Mark, type TagDirective, type Token, type VersionDirective,
  type YamlParser,
} from './yamlh.ts';

/** peek_token: the token at the head of the queue (Go returns a pointer into the queue). */
function peek_token(parser: YamlParser): Token | null {
  if (parser.token_available || yaml_parser_fetch_more_tokens(parser)) {
    const token = tok(parser, parser.tokens_head);
    yaml_parser_unfold_comments(parser, token);
    return token;
  }
  return null;
}

/** yaml_parser_unfold_comments walks through the comments queue and joins all comments behind the position of the provided token into the respective top-level comment slices in the parser. */
function yaml_parser_unfold_comments(parser: YamlParser, token: Token): void {
  while (parser.comments_head < parser.comments.length && token.start_mark.index >= parser.comments[parser.comments_head]!.token_mark.index) {
    const comment = parser.comments[parser.comments_head]!;
    if (comment.head !== null && comment.head.length > 0) {
      if (token.typ === yaml_BLOCK_END_TOKEN) {
        // No heads on ends, so keep comment.head for a follow up token.
        break;
      }
      if (parser.head_comment !== null && parser.head_comment.length > 0) parser.head_comment = appendBytes(parser.head_comment, [0x0a]);
      parser.head_comment = appendBytes(parser.head_comment, comment.head);
    }
    if (comment.foot !== null && comment.foot.length > 0) {
      if (parser.foot_comment !== null && parser.foot_comment.length > 0) parser.foot_comment = appendBytes(parser.foot_comment, [0x0a]);
      parser.foot_comment = appendBytes(parser.foot_comment, comment.foot);
    }
    if (comment.line !== null && comment.line.length > 0) {
      if (parser.line_comment !== null && parser.line_comment.length > 0) parser.line_comment = appendBytes(parser.line_comment, [0x0a]);
      parser.line_comment = appendBytes(parser.line_comment, comment.line);
    }
    // *comment = yaml_comment_t{}
    parser.comments[parser.comments_head] = {
      scan_mark: ZERO_MARK, token_mark: ZERO_MARK, start_mark: ZERO_MARK, end_mark: ZERO_MARK, head: null, line: null, foot: null,
    };
    parser.comments_head++;
  }
}

/** skip_token: remove the next token from the queue (must be called after peek_token). */
function skip_token(parser: YamlParser): void {
  parser.token_available = false;
  parser.tokens_parsed++;
  parser.stream_end_produced = tok(parser, parser.tokens_head).typ === yaml_STREAM_END_TOKEN;
  parser.tokens_head++;
}

/** yaml_parser_parse: get the next event. */
export function yaml_parser_parse(parser: YamlParser, event: Event): boolean {
  // Erase the event object.
  setEvent(event, {});

  // No events after the end of the stream or error.
  if (parser.stream_end_produced || parser.error !== yaml_NO_ERROR || parser.state === yaml_PARSE_END_STATE) return true;

  // Generate the next event.
  return yaml_parser_state_machine(parser, event);
}

/** yaml_parser_set_parser_error */
function yaml_parser_set_parser_error(parser: YamlParser, problem: string, problem_mark: Mark): boolean {
  parser.error = yaml_PARSER_ERROR;
  parser.problem = problem;
  parser.problem_mark = problem_mark;
  return false;
}

/** yaml_parser_set_parser_error_context */
function yaml_parser_set_parser_error_context(parser: YamlParser, context: string, context_mark: Mark, problem: string, problem_mark: Mark): boolean {
  parser.error = yaml_PARSER_ERROR;
  parser.context = context;
  parser.context_mark = context_mark;
  parser.problem = problem;
  parser.problem_mark = problem_mark;
  return false;
}

/** pop parser.states (Go: state = states[len-1]; states = states[:len-1]) */
function pop_state(parser: YamlParser): void {
  parser.state = idx(parser.states, parser.states.length - 1);
  parser.states.length = parser.states.length - 1;
}

/** pop parser.marks */
function pop_mark(parser: YamlParser): Mark {
  const m = idx(parser.marks, parser.marks.length - 1);
  parser.marks.length = parser.marks.length - 1;
  return m;
}

/** yaml_parser_state_machine: state dispatcher. */
function yaml_parser_state_machine(parser: YamlParser, event: Event): boolean {
  switch (parser.state) {
    case yaml_PARSE_STREAM_START_STATE:
      return yaml_parser_parse_stream_start(parser, event);
    case yaml_PARSE_IMPLICIT_DOCUMENT_START_STATE:
      return yaml_parser_parse_document_start(parser, event, true);
    case yaml_PARSE_DOCUMENT_START_STATE:
      return yaml_parser_parse_document_start(parser, event, false);
    case yaml_PARSE_DOCUMENT_CONTENT_STATE:
      return yaml_parser_parse_document_content(parser, event);
    case yaml_PARSE_DOCUMENT_END_STATE:
      return yaml_parser_parse_document_end(parser, event);
    case yaml_PARSE_BLOCK_NODE_STATE:
      return yaml_parser_parse_node(parser, event, true, false);
    case yaml_PARSE_BLOCK_NODE_OR_INDENTLESS_SEQUENCE_STATE:
      return yaml_parser_parse_node(parser, event, true, true);
    case yaml_PARSE_FLOW_NODE_STATE:
      return yaml_parser_parse_node(parser, event, false, false);
    case yaml_PARSE_BLOCK_SEQUENCE_FIRST_ENTRY_STATE:
      return yaml_parser_parse_block_sequence_entry(parser, event, true);
    case yaml_PARSE_BLOCK_SEQUENCE_ENTRY_STATE:
      return yaml_parser_parse_block_sequence_entry(parser, event, false);
    case yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE:
      return yaml_parser_parse_indentless_sequence_entry(parser, event);
    case yaml_PARSE_BLOCK_MAPPING_FIRST_KEY_STATE:
      return yaml_parser_parse_block_mapping_key(parser, event, true);
    case yaml_PARSE_BLOCK_MAPPING_KEY_STATE:
      return yaml_parser_parse_block_mapping_key(parser, event, false);
    case yaml_PARSE_BLOCK_MAPPING_VALUE_STATE:
      return yaml_parser_parse_block_mapping_value(parser, event);
    case yaml_PARSE_FLOW_SEQUENCE_FIRST_ENTRY_STATE:
      return yaml_parser_parse_flow_sequence_entry(parser, event, true);
    case yaml_PARSE_FLOW_SEQUENCE_ENTRY_STATE:
      return yaml_parser_parse_flow_sequence_entry(parser, event, false);
    case yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_KEY_STATE:
      return yaml_parser_parse_flow_sequence_entry_mapping_key(parser, event);
    case yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_VALUE_STATE:
      return yaml_parser_parse_flow_sequence_entry_mapping_value(parser, event);
    case yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_END_STATE:
      return yaml_parser_parse_flow_sequence_entry_mapping_end(parser, event);
    case yaml_PARSE_FLOW_MAPPING_FIRST_KEY_STATE:
      return yaml_parser_parse_flow_mapping_key(parser, event, true);
    case yaml_PARSE_FLOW_MAPPING_KEY_STATE:
      return yaml_parser_parse_flow_mapping_key(parser, event, false);
    case yaml_PARSE_FLOW_MAPPING_VALUE_STATE:
      return yaml_parser_parse_flow_mapping_value(parser, event, false);
    case yaml_PARSE_FLOW_MAPPING_EMPTY_VALUE_STATE:
      return yaml_parser_parse_flow_mapping_value(parser, event, true);
    default:
      goPanic('invalid parser state');
  }
}

/**
 * yaml_parser_parse_stream_start
 *
 * stream   ::= STREAM-START implicit_document? explicit_document* STREAM-END
 *              ************
 */
function yaml_parser_parse_stream_start(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;
  if (token.typ !== yaml_STREAM_START_TOKEN) {
    return yaml_parser_set_parser_error(parser, 'did not find expected <stream-start>', token.start_mark);
  }
  parser.state = yaml_PARSE_IMPLICIT_DOCUMENT_START_STATE;
  setEvent(event, {
    typ: yaml_STREAM_START_EVENT,
    start_mark: token.start_mark,
    end_mark: token.end_mark,
    encoding: token.encoding,
  });
  skip_token(parser);
  return true;
}

/**
 * yaml_parser_parse_document_start
 *
 * implicit_document    ::= block_node DOCUMENT-END*
 *                          *
 * explicit_document    ::= DIRECTIVE* DOCUMENT-START block_node? DOCUMENT-END*
 *                          *************************
 */
function yaml_parser_parse_document_start(parser: YamlParser, event: Event, implicit: boolean): boolean {
  let token = peek_token(parser);
  if (token === null) return false;

  // Parse extra document end indicators.
  if (!implicit) {
    while (token.typ === yaml_DOCUMENT_END_TOKEN) {
      skip_token(parser);
      token = peek_token(parser);
      if (token === null) return false;
    }
  }

  if (implicit && token.typ !== yaml_VERSION_DIRECTIVE_TOKEN &&
    token.typ !== yaml_TAG_DIRECTIVE_TOKEN &&
    token.typ !== yaml_DOCUMENT_START_TOKEN &&
    token.typ !== yaml_STREAM_END_TOKEN) {
    // Parse an implicit document.
    if (!yaml_parser_process_directives(parser, null)) return false;
    parser.states.push(yaml_PARSE_DOCUMENT_END_STATE);
    parser.state = yaml_PARSE_BLOCK_NODE_STATE;

    let head_comment: Bytes | null = null;
    const hc = parser.head_comment;
    if (hc !== null && hc.length > 0) {
      // [Go] Scan the header comment backwards, and if an empty line is found, break
      //      the header so the part before the last empty line goes into the
      //      document header, while the bottom of it goes into a follow up event.
      for (let i = hc.length - 1; i > 0; i--) {
        if (hc[i] === 0x0a) {
          if (i === hc.length - 1) {
            head_comment = hc.slice(0, i);
            parser.head_comment = hc.slice(i + 1);
            break;
          } else if (hc[i - 1] === 0x0a) {
            head_comment = hc.slice(0, i - 1);
            parser.head_comment = hc.slice(i + 1);
            break;
          }
        }
      }
    }

    setEvent(event, {
      typ: yaml_DOCUMENT_START_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
      head_comment,
    });
  } else if (token.typ !== yaml_STREAM_END_TOKEN) {
    // Parse an explicit document.
    const start_mark = token.start_mark;
    const dirs: { version_directive: VersionDirective | null; tag_directives: TagDirective[] | null } = {
      version_directive: null, tag_directives: null,
    };
    if (!yaml_parser_process_directives(parser, dirs)) return false;
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_DOCUMENT_START_TOKEN) {
      yaml_parser_set_parser_error(parser, 'did not find expected <document start>', token.start_mark);
      return false;
    }
    parser.states.push(yaml_PARSE_DOCUMENT_END_STATE);
    parser.state = yaml_PARSE_DOCUMENT_CONTENT_STATE;
    const end_mark = token.end_mark;

    setEvent(event, {
      typ: yaml_DOCUMENT_START_EVENT,
      start_mark,
      end_mark,
      version_directive: dirs.version_directive,
      tag_directives: dirs.tag_directives,
      implicit: false,
    });
    skip_token(parser);
  } else {
    // Parse the stream end.
    parser.state = yaml_PARSE_END_STATE;
    setEvent(event, {
      typ: yaml_STREAM_END_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
    });
    skip_token(parser);
  }
  return true;
}

/**
 * yaml_parser_parse_document_content
 *
 * explicit_document    ::= DIRECTIVE* DOCUMENT-START block_node? DOCUMENT-END*
 *                                                    ***********
 */
function yaml_parser_parse_document_content(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;

  if (token.typ === yaml_VERSION_DIRECTIVE_TOKEN ||
    token.typ === yaml_TAG_DIRECTIVE_TOKEN ||
    token.typ === yaml_DOCUMENT_START_TOKEN ||
    token.typ === yaml_DOCUMENT_END_TOKEN ||
    token.typ === yaml_STREAM_END_TOKEN) {
    pop_state(parser);
    return yaml_parser_process_empty_scalar(parser, event, token.start_mark);
  }
  return yaml_parser_parse_node(parser, event, true, false);
}

/**
 * yaml_parser_parse_document_end
 *
 * implicit_document    ::= block_node DOCUMENT-END*
 *                                     *************
 * explicit_document    ::= DIRECTIVE* DOCUMENT-START block_node? DOCUMENT-END*
 */
function yaml_parser_parse_document_end(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;

  const start_mark = token.start_mark;
  let end_mark = token.start_mark;

  let implicit = true;
  if (token.typ === yaml_DOCUMENT_END_TOKEN) {
    end_mark = token.end_mark;
    skip_token(parser);
    implicit = false;
  }

  parser.tag_directives = [];

  parser.state = yaml_PARSE_DOCUMENT_START_STATE;
  setEvent(event, {
    typ: yaml_DOCUMENT_END_EVENT,
    start_mark,
    end_mark,
    implicit,
  });
  yaml_parser_set_event_comments(parser, event);
  if (event.head_comment !== null && event.head_comment.length > 0 && (event.foot_comment === null || event.foot_comment.length === 0)) {
    event.foot_comment = event.head_comment;
    event.head_comment = null;
  }
  return true;
}

/** yaml_parser_set_event_comments */
function yaml_parser_set_event_comments(parser: YamlParser, event: Event): void {
  event.head_comment = parser.head_comment;
  event.line_comment = parser.line_comment;
  event.foot_comment = parser.foot_comment;
  parser.head_comment = null;
  parser.line_comment = null;
  parser.foot_comment = null;
  parser.tail_comment = null;
  parser.stem_comment = null;
}

/**
 * yaml_parser_parse_node
 *
 * block_node_or_indentless_sequence    ::=
 *                          ALIAS
 *                          *****
 *                          | properties (block_content | indentless_block_sequence)?
 *                            **********  *
 *                          | block_content | indentless_block_sequence
 *                            *
 * block_node           ::= ALIAS
 *                          *****
 *                          | properties block_content?
 *                            ********** *
 *                          | block_content
 *                            *
 * flow_node            ::= ALIAS
 *                          *****
 *                          | properties flow_content?
 *                            ********** *
 *                          | flow_content
 *                            *
 * properties           ::= TAG ANCHOR? | ANCHOR TAG?
 *                          *************************
 * block_content        ::= block_collection | flow_collection | SCALAR
 *                                                               ******
 * flow_content         ::= flow_collection | SCALAR
 *                                            ******
 */
function yaml_parser_parse_node(parser: YamlParser, event: Event, block: boolean, indentless_sequence: boolean): boolean {
  let token = peek_token(parser);
  if (token === null) return false;

  if (token.typ === yaml_ALIAS_TOKEN) {
    pop_state(parser);
    setEvent(event, {
      typ: yaml_ALIAS_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
      anchor: token.value,
    });
    yaml_parser_set_event_comments(parser, event);
    skip_token(parser);
    return true;
  }

  let start_mark = token.start_mark;
  let end_mark = token.start_mark;

  let tag_token = false;
  let tag_handle: Bytes | null = null;
  let tag_suffix: Bytes | null = null;
  let anchor: Bytes | null = null;
  let tag_mark: Mark = ZERO_MARK;
  if (token.typ === yaml_ANCHOR_TOKEN) {
    anchor = token.value;
    start_mark = token.start_mark;
    end_mark = token.end_mark;
    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ === yaml_TAG_TOKEN) {
      tag_token = true;
      tag_handle = token.value;
      tag_suffix = token.suffix;
      tag_mark = token.start_mark;
      end_mark = token.end_mark;
      skip_token(parser);
      token = peek_token(parser);
      if (token === null) return false;
    }
  } else if (token.typ === yaml_TAG_TOKEN) {
    tag_token = true;
    tag_handle = token.value;
    tag_suffix = token.suffix;
    start_mark = token.start_mark;
    tag_mark = token.start_mark;
    end_mark = token.end_mark;
    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ === yaml_ANCHOR_TOKEN) {
      anchor = token.value;
      end_mark = token.end_mark;
      skip_token(parser);
      token = peek_token(parser);
      if (token === null) return false;
    }
  }

  let tag: Bytes | null = null;
  if (tag_token) {
    if (tag_handle === null || tag_handle.length === 0) {
      tag = tag_suffix;
      tag_suffix = null;
    } else {
      for (let i = 0; i < parser.tag_directives.length; i++) {
        if (bytesEqual(parser.tag_directives[i]!.handle, tag_handle)) {
          tag = appendBytes([], parser.tag_directives[i]!.prefix);
          tag = appendBytes(tag, tag_suffix);
          break;
        }
      }
      if (tag === null || tag.length === 0) {
        yaml_parser_set_parser_error_context(parser, 'while parsing a node', start_mark, 'found undefined tag handle', tag_mark);
        return false;
      }
    }
  }

  const implicit = tag === null || tag.length === 0;
  if (indentless_sequence && token.typ === yaml_BLOCK_ENTRY_TOKEN) {
    end_mark = token.end_mark;
    parser.state = yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE;
    setEvent(event, {
      typ: yaml_SEQUENCE_START_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      style: yaml_BLOCK_SEQUENCE_STYLE,
    });
    return true;
  }
  if (token.typ === yaml_SCALAR_TOKEN) {
    let plain_implicit = false;
    let quoted_implicit = false;
    end_mark = token.end_mark;
    if ((implicit && token.style === yaml_PLAIN_SCALAR_STYLE) || (tag !== null && tag.length === 1 && tag[0] === 0x21)) {
      plain_implicit = true;
    } else if (implicit) {
      quoted_implicit = true;
    }
    pop_state(parser);

    setEvent(event, {
      typ: yaml_SCALAR_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      value: token.value,
      implicit: plain_implicit,
      quoted_implicit,
      style: token.style,
    });
    yaml_parser_set_event_comments(parser, event);
    skip_token(parser);
    return true;
  }
  if (token.typ === yaml_FLOW_SEQUENCE_START_TOKEN) {
    // [Go] Some of the events below can be merged as they differ only on style.
    end_mark = token.end_mark;
    parser.state = yaml_PARSE_FLOW_SEQUENCE_FIRST_ENTRY_STATE;
    setEvent(event, {
      typ: yaml_SEQUENCE_START_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      style: yaml_FLOW_SEQUENCE_STYLE,
    });
    yaml_parser_set_event_comments(parser, event);
    return true;
  }
  if (token.typ === yaml_FLOW_MAPPING_START_TOKEN) {
    end_mark = token.end_mark;
    parser.state = yaml_PARSE_FLOW_MAPPING_FIRST_KEY_STATE;
    setEvent(event, {
      typ: yaml_MAPPING_START_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      style: yaml_FLOW_MAPPING_STYLE,
    });
    yaml_parser_set_event_comments(parser, event);
    return true;
  }
  if (block && token.typ === yaml_BLOCK_SEQUENCE_START_TOKEN) {
    end_mark = token.end_mark;
    parser.state = yaml_PARSE_BLOCK_SEQUENCE_FIRST_ENTRY_STATE;
    setEvent(event, {
      typ: yaml_SEQUENCE_START_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      style: yaml_BLOCK_SEQUENCE_STYLE,
    });
    if (parser.stem_comment !== null) {
      event.head_comment = parser.stem_comment;
      parser.stem_comment = null;
    }
    return true;
  }
  if (block && token.typ === yaml_BLOCK_MAPPING_START_TOKEN) {
    end_mark = token.end_mark;
    parser.state = yaml_PARSE_BLOCK_MAPPING_FIRST_KEY_STATE;
    setEvent(event, {
      typ: yaml_MAPPING_START_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      style: yaml_BLOCK_MAPPING_STYLE,
    });
    if (parser.stem_comment !== null) {
      event.head_comment = parser.stem_comment;
      parser.stem_comment = null;
    }
    return true;
  }
  if ((anchor !== null && anchor.length > 0) || (tag !== null && tag.length > 0)) {
    pop_state(parser);

    setEvent(event, {
      typ: yaml_SCALAR_EVENT,
      start_mark,
      end_mark,
      anchor,
      tag,
      implicit,
      quoted_implicit: false,
      style: yaml_PLAIN_SCALAR_STYLE,
    });
    return true;
  }

  let context = 'while parsing a flow node';
  if (block) context = 'while parsing a block node';
  yaml_parser_set_parser_error_context(parser, context, start_mark, 'did not find expected node content', token.start_mark);
  return false;
}

/**
 * yaml_parser_parse_block_sequence_entry
 *
 * block_sequence ::= BLOCK-SEQUENCE-START (BLOCK-ENTRY block_node?)* BLOCK-END
 *                    ********************  *********** *             *********
 */
function yaml_parser_parse_block_sequence_entry(parser: YamlParser, event: Event, first: boolean): boolean {
  if (first) {
    const token = peek_token(parser);
    if (token === null) return false;
    parser.marks.push(token.start_mark);
    skip_token(parser);
  }

  let token = peek_token(parser);
  if (token === null) return false;

  if (token.typ === yaml_BLOCK_ENTRY_TOKEN) {
    const m = token.end_mark;
    const prior_head_len = parser.head_comment === null ? 0 : parser.head_comment.length;
    skip_token(parser);
    yaml_parser_split_stem_comment(parser, prior_head_len);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_BLOCK_ENTRY_TOKEN && token.typ !== yaml_BLOCK_END_TOKEN) {
      parser.states.push(yaml_PARSE_BLOCK_SEQUENCE_ENTRY_STATE);
      return yaml_parser_parse_node(parser, event, true, false);
    } else {
      parser.state = yaml_PARSE_BLOCK_SEQUENCE_ENTRY_STATE;
      return yaml_parser_process_empty_scalar(parser, event, m);
    }
  }
  if (token.typ === yaml_BLOCK_END_TOKEN) {
    pop_state(parser);
    pop_mark(parser);

    setEvent(event, {
      typ: yaml_SEQUENCE_END_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
    });

    skip_token(parser);
    return true;
  }

  const context_mark = pop_mark(parser);
  return yaml_parser_set_parser_error_context(parser, 'while parsing a block collection', context_mark,
    "did not find expected '-' indicator", token.start_mark);
}

/**
 * yaml_parser_parse_indentless_sequence_entry
 *
 * indentless_sequence  ::= (BLOCK-ENTRY block_node?)+
 *                           *********** *
 */
function yaml_parser_parse_indentless_sequence_entry(parser: YamlParser, event: Event): boolean {
  let token = peek_token(parser);
  if (token === null) return false;

  if (token.typ === yaml_BLOCK_ENTRY_TOKEN) {
    const m = token.end_mark;
    const prior_head_len = parser.head_comment === null ? 0 : parser.head_comment.length;
    skip_token(parser);
    yaml_parser_split_stem_comment(parser, prior_head_len);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_BLOCK_ENTRY_TOKEN &&
      token.typ !== yaml_KEY_TOKEN &&
      token.typ !== yaml_VALUE_TOKEN &&
      token.typ !== yaml_BLOCK_END_TOKEN) {
      parser.states.push(yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE);
      return yaml_parser_parse_node(parser, event, true, false);
    }
    parser.state = yaml_PARSE_INDENTLESS_SEQUENCE_ENTRY_STATE;
    return yaml_parser_process_empty_scalar(parser, event, m);
  }
  pop_state(parser);

  setEvent(event, {
    typ: yaml_SEQUENCE_END_EVENT,
    start_mark: token.start_mark,
    end_mark: token.start_mark, // [Go] Shouldn't this be token.end_mark?
  });
  return true;
}

/**
 * yaml_parser_split_stem_comment: split stem comment from head comment.
 *
 * When a sequence or map is found under a sequence entry, the former head comment
 * is assigned to the underlying sequence or map as a whole, not the individual
 * sequence or map entry as would be expected otherwise. To handle this case the
 * previous head comment is moved aside as the stem comment.
 */
function yaml_parser_split_stem_comment(parser: YamlParser, stem_len: number): void {
  if (stem_len === 0) return;

  const token = peek_token(parser);
  if (token === null || token.typ !== yaml_BLOCK_SEQUENCE_START_TOKEN && token.typ !== yaml_BLOCK_MAPPING_START_TOKEN) return;

  const hc = parser.head_comment ?? [];
  if (stem_len > hc.length) goPanic(`runtime error: slice bounds out of range [:${stem_len}] with capacity ${hc.length}`);
  parser.stem_comment = hc.slice(0, stem_len);
  if (hc.length === stem_len) {
    parser.head_comment = null;
  } else {
    // Copy suffix to prevent very strange bugs if someone ever appends
    // further bytes to the prefix in the stem_comment slice above.
    parser.head_comment = appendBytes(null, hc.slice(stem_len + 1));
  }
}

/**
 * yaml_parser_parse_block_mapping_key
 *
 * block_mapping        ::= BLOCK-MAPPING_START
 *                          *******************
 *                          ((KEY block_node_or_indentless_sequence?)?
 *                            *** *
 *                          (VALUE block_node_or_indentless_sequence?)?)*
 *
 *                          BLOCK-END
 *                          *********
 */
function yaml_parser_parse_block_mapping_key(parser: YamlParser, event: Event, first: boolean): boolean {
  if (first) {
    const token = peek_token(parser);
    if (token === null) return false;
    parser.marks.push(token.start_mark);
    skip_token(parser);
  }

  let token = peek_token(parser);
  if (token === null) return false;

  // [Go] A tail comment was left from the prior mapping value processed. Emit an event
  //      as it needs to be processed with that value and not the following key.
  if (parser.tail_comment !== null && parser.tail_comment.length > 0) {
    setEvent(event, {
      typ: yaml_TAIL_COMMENT_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
      foot_comment: parser.tail_comment,
    });
    parser.tail_comment = null;
    return true;
  }

  if (token.typ === yaml_KEY_TOKEN) {
    const m = token.end_mark;
    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_KEY_TOKEN &&
      token.typ !== yaml_VALUE_TOKEN &&
      token.typ !== yaml_BLOCK_END_TOKEN) {
      parser.states.push(yaml_PARSE_BLOCK_MAPPING_VALUE_STATE);
      return yaml_parser_parse_node(parser, event, true, true);
    } else {
      parser.state = yaml_PARSE_BLOCK_MAPPING_VALUE_STATE;
      return yaml_parser_process_empty_scalar(parser, event, m);
    }
  } else if (token.typ === yaml_BLOCK_END_TOKEN) {
    pop_state(parser);
    pop_mark(parser);
    setEvent(event, {
      typ: yaml_MAPPING_END_EVENT,
      start_mark: token.start_mark,
      end_mark: token.end_mark,
    });
    yaml_parser_set_event_comments(parser, event);
    skip_token(parser);
    return true;
  }

  const context_mark = pop_mark(parser);
  return yaml_parser_set_parser_error_context(parser, 'while parsing a block mapping', context_mark,
    'did not find expected key', token.start_mark);
}

/**
 * yaml_parser_parse_block_mapping_value
 *
 * block_mapping        ::= BLOCK-MAPPING_START
 *
 *                          ((KEY block_node_or_indentless_sequence?)?
 *
 *                          (VALUE block_node_or_indentless_sequence?)?)*
 *                           ***** *
 *                          BLOCK-END
 */
function yaml_parser_parse_block_mapping_value(parser: YamlParser, event: Event): boolean {
  let token = peek_token(parser);
  if (token === null) return false;
  if (token.typ === yaml_VALUE_TOKEN) {
    const m = token.end_mark;
    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_KEY_TOKEN &&
      token.typ !== yaml_VALUE_TOKEN &&
      token.typ !== yaml_BLOCK_END_TOKEN) {
      parser.states.push(yaml_PARSE_BLOCK_MAPPING_KEY_STATE);
      return yaml_parser_parse_node(parser, event, true, true);
    }
    parser.state = yaml_PARSE_BLOCK_MAPPING_KEY_STATE;
    return yaml_parser_process_empty_scalar(parser, event, m);
  }
  parser.state = yaml_PARSE_BLOCK_MAPPING_KEY_STATE;
  return yaml_parser_process_empty_scalar(parser, event, token.start_mark);
}

/**
 * yaml_parser_parse_flow_sequence_entry
 *
 * flow_sequence        ::= FLOW-SEQUENCE-START
 *                          *******************
 *                          (flow_sequence_entry FLOW-ENTRY)*
 *                           *                   **********
 *                          flow_sequence_entry?
 *                          *
 *                          FLOW-SEQUENCE-END
 *                          *****************
 * flow_sequence_entry  ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                          *
 */
function yaml_parser_parse_flow_sequence_entry(parser: YamlParser, event: Event, first: boolean): boolean {
  if (first) {
    const token = peek_token(parser);
    if (token === null) return false;
    parser.marks.push(token.start_mark);
    skip_token(parser);
  }
  let token = peek_token(parser);
  if (token === null) return false;
  if (token.typ !== yaml_FLOW_SEQUENCE_END_TOKEN) {
    if (!first) {
      if (token.typ === yaml_FLOW_ENTRY_TOKEN) {
        skip_token(parser);
        token = peek_token(parser);
        if (token === null) return false;
      } else {
        const context_mark = pop_mark(parser);
        return yaml_parser_set_parser_error_context(parser, 'while parsing a flow sequence', context_mark,
          "did not find expected ',' or ']'", token.start_mark);
      }
    }

    if (token.typ === yaml_KEY_TOKEN) {
      parser.state = yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_KEY_STATE;
      setEvent(event, {
        typ: yaml_MAPPING_START_EVENT,
        start_mark: token.start_mark,
        end_mark: token.end_mark,
        implicit: true,
        style: yaml_FLOW_MAPPING_STYLE,
      });
      skip_token(parser);
      return true;
    } else if (token.typ !== yaml_FLOW_SEQUENCE_END_TOKEN) {
      parser.states.push(yaml_PARSE_FLOW_SEQUENCE_ENTRY_STATE);
      return yaml_parser_parse_node(parser, event, false, false);
    }
  }

  pop_state(parser);
  pop_mark(parser);

  setEvent(event, {
    typ: yaml_SEQUENCE_END_EVENT,
    start_mark: token.start_mark,
    end_mark: token.end_mark,
  });
  yaml_parser_set_event_comments(parser, event);

  skip_token(parser);
  return true;
}

/**
 * yaml_parser_parse_flow_sequence_entry_mapping_key
 *
 * flow_sequence_entry  ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                                      *** *
 */
function yaml_parser_parse_flow_sequence_entry_mapping_key(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;
  if (token.typ !== yaml_VALUE_TOKEN &&
    token.typ !== yaml_FLOW_ENTRY_TOKEN &&
    token.typ !== yaml_FLOW_SEQUENCE_END_TOKEN) {
    parser.states.push(yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_VALUE_STATE);
    return yaml_parser_parse_node(parser, event, false, false);
  }
  const m = token.end_mark;
  skip_token(parser);
  parser.state = yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_VALUE_STATE;
  return yaml_parser_process_empty_scalar(parser, event, m);
}

/**
 * yaml_parser_parse_flow_sequence_entry_mapping_value
 *
 * flow_sequence_entry  ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                                                      ***** *
 */
function yaml_parser_parse_flow_sequence_entry_mapping_value(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;
  // Go keeps `token` as a pointer into the queue's backing array; the
  // inner `token :=` below shadows it, and the empty scalar's mark is read
  // through the outer pointer after the queue may have been compacted.
  const outerArr = parser.tokens;
  const outerIdx = parser.tokens_head;
  if (token.typ === yaml_VALUE_TOKEN) {
    skip_token(parser);
    const inner = peek_token(parser);
    if (inner === null) return false;
    if (inner.typ !== yaml_FLOW_ENTRY_TOKEN && inner.typ !== yaml_FLOW_SEQUENCE_END_TOKEN) {
      parser.states.push(yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_END_STATE);
      return yaml_parser_parse_node(parser, event, false, false);
    }
  }
  parser.state = yaml_PARSE_FLOW_SEQUENCE_ENTRY_MAPPING_END_STATE;
  return yaml_parser_process_empty_scalar(parser, event, outerArr[outerIdx]!.start_mark);
}

/**
 * yaml_parser_parse_flow_sequence_entry_mapping_end
 *
 * flow_sequence_entry  ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                                                                      *
 */
function yaml_parser_parse_flow_sequence_entry_mapping_end(parser: YamlParser, event: Event): boolean {
  const token = peek_token(parser);
  if (token === null) return false;
  parser.state = yaml_PARSE_FLOW_SEQUENCE_ENTRY_STATE;
  setEvent(event, {
    typ: yaml_MAPPING_END_EVENT,
    start_mark: token.start_mark,
    end_mark: token.start_mark, // [Go] Shouldn't this be end_mark?
  });
  return true;
}

/**
 * yaml_parser_parse_flow_mapping_key
 *
 * flow_mapping         ::= FLOW-MAPPING-START
 *                          ******************
 *                          (flow_mapping_entry FLOW-ENTRY)*
 *                           *                  **********
 *                          flow_mapping_entry?
 *                          ******************
 *                          FLOW-MAPPING-END
 *                          ****************
 * flow_mapping_entry   ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                          *           *** *
 */
function yaml_parser_parse_flow_mapping_key(parser: YamlParser, event: Event, first: boolean): boolean {
  if (first) {
    const token = peek_token(parser);
    if (token === null) goPanic('runtime error: invalid memory address or nil pointer dereference');
    parser.marks.push(token.start_mark);
    skip_token(parser);
  }

  let token = peek_token(parser);
  if (token === null) return false;

  if (token.typ !== yaml_FLOW_MAPPING_END_TOKEN) {
    if (!first) {
      if (token.typ === yaml_FLOW_ENTRY_TOKEN) {
        skip_token(parser);
        token = peek_token(parser);
        if (token === null) return false;
      } else {
        const context_mark = pop_mark(parser);
        return yaml_parser_set_parser_error_context(parser, 'while parsing a flow mapping', context_mark,
          "did not find expected ',' or '}'", token.start_mark);
      }
    }

    if (token.typ === yaml_KEY_TOKEN) {
      skip_token(parser);
      token = peek_token(parser);
      if (token === null) return false;
      if (token.typ !== yaml_VALUE_TOKEN &&
        token.typ !== yaml_FLOW_ENTRY_TOKEN &&
        token.typ !== yaml_FLOW_MAPPING_END_TOKEN) {
        parser.states.push(yaml_PARSE_FLOW_MAPPING_VALUE_STATE);
        return yaml_parser_parse_node(parser, event, false, false);
      } else {
        parser.state = yaml_PARSE_FLOW_MAPPING_VALUE_STATE;
        return yaml_parser_process_empty_scalar(parser, event, token.start_mark);
      }
    } else if (token.typ !== yaml_FLOW_MAPPING_END_TOKEN) {
      parser.states.push(yaml_PARSE_FLOW_MAPPING_EMPTY_VALUE_STATE);
      return yaml_parser_parse_node(parser, event, false, false);
    }
  }

  pop_state(parser);
  pop_mark(parser);
  setEvent(event, {
    typ: yaml_MAPPING_END_EVENT,
    start_mark: token.start_mark,
    end_mark: token.end_mark,
  });
  yaml_parser_set_event_comments(parser, event);
  skip_token(parser);
  return true;
}

/**
 * yaml_parser_parse_flow_mapping_value
 *
 * flow_mapping_entry   ::= flow_node | KEY flow_node? (VALUE flow_node?)?
 *                                   *                  ***** *
 */
function yaml_parser_parse_flow_mapping_value(parser: YamlParser, event: Event, empty: boolean): boolean {
  let token = peek_token(parser);
  if (token === null) return false;
  if (empty) {
    parser.state = yaml_PARSE_FLOW_MAPPING_KEY_STATE;
    return yaml_parser_process_empty_scalar(parser, event, token.start_mark);
  }
  if (token.typ === yaml_VALUE_TOKEN) {
    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
    if (token.typ !== yaml_FLOW_ENTRY_TOKEN && token.typ !== yaml_FLOW_MAPPING_END_TOKEN) {
      parser.states.push(yaml_PARSE_FLOW_MAPPING_KEY_STATE);
      return yaml_parser_parse_node(parser, event, false, false);
    }
  }
  parser.state = yaml_PARSE_FLOW_MAPPING_KEY_STATE;
  return yaml_parser_process_empty_scalar(parser, event, token.start_mark);
}

/** yaml_parser_process_empty_scalar: generate an empty scalar event. */
function yaml_parser_process_empty_scalar(_parser: YamlParser, event: Event, m: Mark): boolean {
  setEvent(event, {
    typ: yaml_SCALAR_EVENT,
    start_mark: m,
    end_mark: m,
    value: null, // Empty
    implicit: true,
    style: yaml_PLAIN_SCALAR_STYLE,
  });
  return true;
}

const default_tag_directives: TagDirective[] = [
  { handle: goBytes('!'), prefix: goBytes('!') },
  { handle: goBytes('!!'), prefix: goBytes('tag:yaml.org,2002:') },
];

/** yaml_parser_process_directives: parse directives (dirs = Go's two out-parameters, null for nil). */
function yaml_parser_process_directives(
  parser: YamlParser,
  dirs: { version_directive: VersionDirective | null; tag_directives: TagDirective[] | null } | null,
): boolean {
  let version_directive: VersionDirective | null = null;
  let tag_directives: TagDirective[] | null = null;

  let token = peek_token(parser);
  if (token === null) return false;

  while (token.typ === yaml_VERSION_DIRECTIVE_TOKEN || token.typ === yaml_TAG_DIRECTIVE_TOKEN) {
    if (token.typ === yaml_VERSION_DIRECTIVE_TOKEN) {
      if (version_directive !== null) {
        yaml_parser_set_parser_error(parser, 'found duplicate %YAML directive', token.start_mark);
        return false;
      }
      if (token.major !== 1 || token.minor !== 1) {
        yaml_parser_set_parser_error(parser, 'found incompatible YAML document', token.start_mark);
        return false;
      }
      version_directive = { major: token.major, minor: token.minor };
    } else if (token.typ === yaml_TAG_DIRECTIVE_TOKEN) {
      const value: TagDirective = { handle: token.value ?? [], prefix: token.prefix ?? [] };
      if (!yaml_parser_append_tag_directive(parser, value, false, token.start_mark)) return false;
      (tag_directives ??= []).push(value);
    }

    skip_token(parser);
    token = peek_token(parser);
    if (token === null) return false;
  }

  for (let i = 0; i < default_tag_directives.length; i++) {
    if (!yaml_parser_append_tag_directive(parser, default_tag_directives[i]!, true, token.start_mark)) return false;
  }

  if (dirs !== null) {
    dirs.version_directive = version_directive;
    dirs.tag_directives = tag_directives;
  }
  return true;
}

/** yaml_parser_append_tag_directive: append a tag directive to the directives stack. */
function yaml_parser_append_tag_directive(parser: YamlParser, value: TagDirective, allow_duplicates: boolean, m: Mark): boolean {
  for (let i = 0; i < parser.tag_directives.length; i++) {
    if (bytesEqual(value.handle, parser.tag_directives[i]!.handle)) {
      if (allow_duplicates) return true;
      return yaml_parser_set_parser_error(parser, 'found duplicate %TAG directive', m);
    }
  }

  // [Go] I suspect the copy is unnecessary. This was likely done
  // because there was no way to track ownership of the data.
  parser.tag_directives.push({ handle: value.handle.slice(), prefix: value.prefix.slice() });
  return true;
}
