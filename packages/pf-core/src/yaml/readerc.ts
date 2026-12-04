// readerc.ts — gopkg.in/yaml.v3 v3.0.1 readerc.go in TS (polyforge#286
// dev.29 B1): BOM detection, UTF-8 / UTF-16LE / UTF-16BE decoding into the
// UTF-8 working buffer, the reader errors, and the exact buffering (a
// 512-byte raw buffer decoded whole, a 1536-byte working buffer, NUL
// padding at EOF) — which input chunk an invalid byte sits in decides when
// its error surfaces, so the chunking is kept as Go has it.
//
// Ported from readerc.go: Copyright (c) 2011-2019 Canonical Ltd, Copyright
// (c) 2006-2010 Kirill Simonov; MIT license.

import { yaml_read_handler } from './apic.ts';
import { goPanic, indexPanic } from './errors.ts';
import {
  input_raw_buffer_size, yaml_ANY_ENCODING, yaml_READER_ERROR, yaml_UTF16BE_ENCODING, yaml_UTF16LE_ENCODING,
  yaml_UTF8_ENCODING, type YamlParser,
} from './yamlh.ts';

/** yaml_parser_set_reader_error */
function yaml_parser_set_reader_error(parser: YamlParser, problem: string, offset: number, value: number): boolean {
  parser.error = yaml_READER_ERROR;
  parser.problem = problem;
  parser.problem_offset = offset;
  parser.problem_value = value;
  return false;
}

/** yaml_parser_determine_encoding */
function yaml_parser_determine_encoding(parser: YamlParser): boolean {
  // Ensure that we had enough bytes in the raw buffer.
  while (!parser.eof && parser.raw_buffer_len - parser.raw_buffer_pos < 3) {
    if (!yaml_parser_update_raw_buffer(parser)) return false;
  }
  // Determine the encoding.
  const buf = parser.raw_buffer;
  const pos = parser.raw_buffer_pos;
  const avail = parser.raw_buffer_len - pos;
  if (avail >= 2 && buf[pos] === 0xff && buf[pos + 1] === 0xfe) {
    parser.encoding = yaml_UTF16LE_ENCODING;
    parser.raw_buffer_pos += 2;
    parser.offset += 2;
  } else if (avail >= 2 && buf[pos] === 0xfe && buf[pos + 1] === 0xff) {
    parser.encoding = yaml_UTF16BE_ENCODING;
    parser.raw_buffer_pos += 2;
    parser.offset += 2;
  } else if (avail >= 3 && buf[pos] === 0xef && buf[pos + 1] === 0xbb && buf[pos + 2] === 0xbf) {
    parser.encoding = yaml_UTF8_ENCODING;
    parser.raw_buffer_pos += 3;
    parser.offset += 3;
  } else {
    parser.encoding = yaml_UTF8_ENCODING;
  }
  return true;
}

/** yaml_parser_update_raw_buffer */
function yaml_parser_update_raw_buffer(parser: YamlParser): boolean {
  // Return if the raw buffer is full.
  if (parser.raw_buffer_pos === 0 && parser.raw_buffer_len === input_raw_buffer_size) return true;
  // Return on EOF.
  if (parser.eof) return true;
  // Move the remaining bytes in the raw buffer to the beginning.
  if (parser.raw_buffer_pos > 0 && parser.raw_buffer_pos < parser.raw_buffer_len) {
    parser.raw_buffer.copyWithin(0, parser.raw_buffer_pos, parser.raw_buffer_len);
  }
  parser.raw_buffer_len -= parser.raw_buffer_pos;
  parser.raw_buffer_pos = 0;
  // Call the read handler to fill the buffer.
  const n = yaml_read_handler(parser, parser.raw_buffer, parser.raw_buffer_len, input_raw_buffer_size);
  if (n < 0) parser.eof = true;
  else parser.raw_buffer_len += n;
  return true;
}

/**
 * yaml_parser_update_buffer: ensure that the buffer contains at least
 * `length` characters (padded with NULs past EOF).
 */
export function yaml_parser_update_buffer(parser: YamlParser, length: number): boolean {
  if (parser.source === null) goPanic('read handler must be set');

  // Return if the buffer contains enough characters.
  if (parser.unread >= length) return true;

  // Determine the input encoding if it is not known yet.
  if (parser.encoding === yaml_ANY_ENCODING) {
    if (!yaml_parser_determine_encoding(parser)) return false;
  }

  // Move the unread characters to the beginning of the buffer.
  const backing = parser.buffer_backing;
  let buffer_len = parser.buffer.length;
  if (parser.buffer_pos > 0 && parser.buffer_pos < buffer_len) {
    backing.copyWithin(0, parser.buffer_pos, buffer_len);
    buffer_len -= parser.buffer_pos;
    parser.buffer_pos = 0;
  } else if (parser.buffer_pos === buffer_len) {
    buffer_len = 0;
    parser.buffer_pos = 0;
  }

  // Open the whole buffer for writing, and cut it before returning (a
  // decoding error returns with it open, as Go's does).
  parser.buffer = backing;
  const put = (b: number): void => {
    if (buffer_len >= backing.length) indexPanic(buffer_len, backing.length);
    backing[buffer_len++] = b;
  };

  // Fill the buffer until it has enough characters.
  let first = true;
  while (parser.unread < length) {
    // Fill the raw buffer if necessary.
    if (!first || parser.raw_buffer_pos === parser.raw_buffer_len) {
      if (!yaml_parser_update_raw_buffer(parser)) {
        parser.buffer = backing.subarray(0, buffer_len);
        return false;
      }
    }
    first = false;

    // Decode the raw buffer.
    const raw = parser.raw_buffer;
    inner: while (parser.raw_buffer_pos !== parser.raw_buffer_len) {
      let value = 0;
      let w = 0;
      const raw_unread = parser.raw_buffer_len - parser.raw_buffer_pos;
      const rp = parser.raw_buffer_pos;

      // Decode the next character.
      switch (parser.encoding) {
        case yaml_UTF8_ENCODING: {
          // Determine the length of the UTF-8 sequence.
          let octet = raw[rp]!;
          if ((octet & 0x80) === 0x00) w = 1;
          else if ((octet & 0xe0) === 0xc0) w = 2;
          else if ((octet & 0xf0) === 0xe0) w = 3;
          else if ((octet & 0xf8) === 0xf0) w = 4;
          else {
            // The leading octet is invalid.
            return yaml_parser_set_reader_error(parser, 'invalid leading UTF-8 octet', parser.offset, octet);
          }
          // Check if the raw buffer contains an incomplete character.
          if (w > raw_unread) {
            if (parser.eof) {
              return yaml_parser_set_reader_error(parser, 'incomplete UTF-8 octet sequence', parser.offset, -1);
            }
            break inner;
          }
          // Decode the leading octet.
          if ((octet & 0x80) === 0x00) value = octet & 0x7f;
          else if ((octet & 0xe0) === 0xc0) value = octet & 0x1f;
          else if ((octet & 0xf0) === 0xe0) value = octet & 0x0f;
          else value = octet & 0x07;
          // Check and decode the trailing octets.
          for (let k = 1; k < w; k++) {
            octet = raw[rp + k]!;
            // Check if the octet is valid.
            if ((octet & 0xc0) !== 0x80) {
              return yaml_parser_set_reader_error(parser, 'invalid trailing UTF-8 octet', parser.offset + k, octet);
            }
            // Decode the octet.
            value = (value << 6) + (octet & 0x3f);
          }
          // Check the length of the sequence against the value.
          if (!(w === 1 || w === 2 && value >= 0x80 || w === 3 && value >= 0x800 || w === 4 && value >= 0x10000)) {
            return yaml_parser_set_reader_error(parser, 'invalid length of a UTF-8 sequence', parser.offset, -1);
          }
          // Check the range of the value.
          if (value >= 0xd800 && value <= 0xdfff || value > 0x10ffff) {
            return yaml_parser_set_reader_error(parser, 'invalid Unicode character', parser.offset, value);
          }
          break;
        }
        case yaml_UTF16LE_ENCODING:
        case yaml_UTF16BE_ENCODING: {
          const low = parser.encoding === yaml_UTF16LE_ENCODING ? 0 : 1;
          const high = parser.encoding === yaml_UTF16LE_ENCODING ? 1 : 0;
          // Check for incomplete UTF-16 character.
          if (raw_unread < 2) {
            if (parser.eof) {
              return yaml_parser_set_reader_error(parser, 'incomplete UTF-16 character', parser.offset, -1);
            }
            break inner;
          }
          // Get the character.
          value = raw[rp + low]! + (raw[rp + high]! << 8);
          // Check for unexpected low surrogate area.
          if ((value & 0xfc00) === 0xdc00) {
            return yaml_parser_set_reader_error(parser, 'unexpected low surrogate area', parser.offset, value);
          }
          // Check for a high surrogate area.
          if ((value & 0xfc00) === 0xd800) {
            w = 4;
            // Check for incomplete surrogate pair.
            if (raw_unread < 4) {
              if (parser.eof) {
                return yaml_parser_set_reader_error(parser, 'incomplete UTF-16 surrogate pair', parser.offset, -1);
              }
              break inner;
            }
            // Get the next character.
            const value2 = raw[rp + low + 2]! + (raw[rp + high + 2]! << 8);
            // Check for a low surrogate area.
            if ((value2 & 0xfc00) !== 0xdc00) {
              return yaml_parser_set_reader_error(parser, 'expected low surrogate area', parser.offset + 2, value2);
            }
            // Generate the value of the surrogate pair.
            value = 0x10000 + ((value & 0x3ff) << 10) + (value2 & 0x3ff);
          } else {
            w = 2;
          }
          break;
        }
        default:
          goPanic('impossible');
      }

      // Check if the character is in the allowed range:
      //      #x9 | #xA | #xD | [#x20-#x7E]               (8 bit)
      //      | #x85 | [#xA0-#xD7FF] | [#xE000-#xFFFD]    (16 bit)
      //      | [#x10000-#x10FFFF]                        (32 bit)
      if (!(value === 0x09 || value === 0x0a || value === 0x0d || value >= 0x20 && value <= 0x7e || value === 0x85 ||
        value >= 0xa0 && value <= 0xd7ff || value >= 0xe000 && value <= 0xfffd || value >= 0x10000 && value <= 0x10ffff)) {
        return yaml_parser_set_reader_error(parser, 'control characters are not allowed', parser.offset, value);
      }

      // Move the raw pointers.
      parser.raw_buffer_pos += w;
      parser.offset += w;

      // Finally put the character into the buffer.
      if (value <= 0x7f) {
        put(value);
      } else if (value <= 0x7ff) {
        put(0xc0 + (value >> 6));
        put(0x80 + (value & 0x3f));
      } else if (value <= 0xffff) {
        put(0xe0 + (value >> 12));
        put(0x80 + ((value >> 6) & 0x3f));
        put(0x80 + (value & 0x3f));
      } else {
        put(0xf0 + (value >> 18));
        put(0x80 + ((value >> 12) & 0x3f));
        put(0x80 + ((value >> 6) & 0x3f));
        put(0x80 + (value & 0x3f));
      }
      parser.unread++;
    }

    // On EOF, put NUL into the buffer and return.
    if (parser.eof) {
      put(0);
      parser.unread++;
      break;
    }
  }
  // [Go] To return true, we need to have the given length in the buffer.
  while (buffer_len < length) put(0);
  parser.buffer = backing.subarray(0, buffer_len);
  return true;
}
