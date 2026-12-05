// yamlh.ts — the slice of gopkg.in/yaml.v3 v3.0.1 yamlh.go and
// yamlprivateh.go the `.polyforge.yaml` editor's emitter port uses
// (config/yamledit.ts; polyforge#286 dev.29 B1, cut to it in dev.30 COMPAT
// when compose.ts replaced the reader, scanner and parser): the event and
// style constants and the byte-class helpers.
//
// Ported from yamlh.go / yamlprivateh.go: Copyright (c) 2011-2019 Canonical
// Ltd, Copyright (c) 2006-2010 Kirill Simonov; MIT license.

import { indexPanic } from './errors.ts';

// yaml_scalar_style_t
export const yaml_ANY_SCALAR_STYLE = 0;
export const yaml_PLAIN_SCALAR_STYLE = 2;
export const yaml_SINGLE_QUOTED_SCALAR_STYLE = 4;
export const yaml_DOUBLE_QUOTED_SCALAR_STYLE = 8;
export const yaml_LITERAL_SCALAR_STYLE = 16;
export const yaml_FOLDED_SCALAR_STYLE = 32;

// yaml_sequence_style_t
export const yaml_BLOCK_SEQUENCE_STYLE = 1;
export const yaml_FLOW_SEQUENCE_STYLE = 2;

// yaml_mapping_style_t
export const yaml_BLOCK_MAPPING_STYLE = 1;
export const yaml_FLOW_MAPPING_STYLE = 2;

// yaml_event_type_t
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

const eventStrings = [
  'none', 'stream start', 'stream end', 'document start', 'document end', 'alias', 'scalar',
  'sequence start', 'sequence end', 'mapping start', 'mapping end', 'tail comment',
];

/** yaml_event_type_t.String */
export function eventString(e: number): string {
  if (e < 0 || e >= eventStrings.length) return `unknown event ${e}`;
  return eventStrings[e]!;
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

/** is_bom (checks the start of the slice, as Go's does) */
export function is_bom(b: Uint8Array, _i: number): boolean {
  return at(b, 0) === 0xef && at(b, 1) === 0xbb && at(b, 2) === 0xbf;
}

/** is_space */
export function is_space(b: Uint8Array, i: number): boolean {
  return at(b, i) === 0x20;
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

/** is_blankz */
export function is_blankz(b: Uint8Array, i: number): boolean {
  const c = at(b, i);
  return c === 0x20 || c === 0x09 || is_break(b, i) || c === 0;
}

/** width */
export function width(b: number): number {
  if ((b & 0x80) === 0x00) return 1;
  if ((b & 0xe0) === 0xc0) return 2;
  if ((b & 0xf0) === 0xe0) return 3;
  if ((b & 0xf8) === 0xf0) return 4;
  return 0;
}
