// apic.ts — the parser half of gopkg.in/yaml.v3 v3.0.1 apic.go in TS
// (polyforge#286 dev.29 B1): the token queue, parser creation and the
// input sources. The emitter and event constructors are not ported (the
// parser builds its events in place).
//
// Ported from apic.go: Copyright (c) 2011-2019 Canonical Ltd, Copyright
// (c) 2006-2010 Kirill Simonov; MIT license.
//
// The token queue's Go capacity is emulated: the scanner looks at
// len(parser.tokens) (scan_to_next_token, scan_comments), and that length
// shrinks only when yaml_insert_token compacts a full slice, so when it
// compacts must match Go. TOKEN_CAPS is the capacity sequence Go 1.26's
// append gives a []yaml_token_t (144-byte elements with pointers) growing
// one element at a time, measured with go1.26.11 on amd64.

import { goPanic } from './errors.ts';
import { YamlParser, type Token } from './yamlh.ts';

const TOKEN_CAPS = [
  1, 2, 4, 8, 18, 37, 75, 151, 341, 625, 1024, 1479, 2048, 2787, 3697, 4835, 6257, 8021, 10240, 13027,
  16497, 20821, 26225, 32995, 41472, 52053, 65308, 81863, 102570, 128455, 160768, 201159,
];

function nextTokenCap(cap: number): number {
  for (const c of TOKEN_CAPS) if (c > cap) return c;
  return cap + ((cap + 3 * 256) >> 2);
}

/** yaml_insert_token */
export function yaml_insert_token(parser: YamlParser, pos: number, token: Token): void {
  let t = parser.tokens;
  // Check if we can move the queue at the beginning of the buffer.
  if (parser.tokens_head > 0 && parser.tokens_len === t.length) {
    if (parser.tokens_head !== parser.tokens_len) {
      for (let i = parser.tokens_head; i < parser.tokens_len; i++) t[i - parser.tokens_head] = t[i]!;
    }
    parser.tokens_len -= parser.tokens_head;
    parser.tokens_head = 0;
  }
  // append: a full slice moves to a new, larger backing array
  if (parser.tokens_len === t.length) {
    const grown = new Array<Token>(nextTokenCap(t.length));
    for (let i = 0; i < parser.tokens_len; i++) grown[i] = t[i]!;
    t = parser.tokens = grown;
  }
  t[parser.tokens_len++] = token;
  if (pos < 0) return;
  const at = parser.tokens_head + pos;
  for (let i = parser.tokens_len - 1; i > at; i--) t[i] = t[i - 1]!;
  t[at] = token;
}

/** yaml_parser_initialize */
export function yaml_parser_initialize(): YamlParser {
  return new YamlParser();
}

/**
 * yaml_parser_set_input_string / yaml_parser_set_input_reader over a
 * bytes.Reader: both read handlers copy what is left into the free part of
 * the raw buffer and report io.EOF only on a read that finds nothing left.
 */
export function yaml_parser_set_input(parser: YamlParser, input: Uint8Array): void {
  if (parser.source !== null) goPanic('must set the input source only once');
  parser.source = { input, pos: 0 };
}

/** yaml_string_read_handler / yaml_reader_read_handler: n bytes copied into dst at off, or -1 for io.EOF. */
export function yaml_read_handler(parser: YamlParser, dst: Uint8Array, off: number, end: number): number {
  const src = parser.source!;
  if (src.pos >= src.input.length) return -1;
  const n = Math.min(end - off, src.input.length - src.pos);
  dst.set(src.input.subarray(src.pos, src.pos + n), off);
  src.pos += n;
  return n;
}
