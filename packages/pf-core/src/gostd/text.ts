// text.ts — Go string semantics (polyforge#286 dev.29 B2; the one copy
// since dev.30 GOSTD): a lossless bytes↔string mapping, utf8.DecodeRune,
// Go's unicode.IsSpace / strings.TrimSpace, per-rune strings.ToLower,
// strconv.Quote (fmt %q) and the code-point string order of sort.Strings.
//
// A Go string is bytes; a file holding invalid UTF-8 still parses and an
// editor that leaves a line alone writes its bytes back unchanged. The TS
// port keeps that by decoding with "surrogate escape": a byte that is not
// part of a valid UTF-8 sequence (Go's utf8.DecodeRune rules: no overlong
// forms, no surrogates, nothing above U+10FFFF) becomes the lone surrogate
// U+DC00+byte, and encoding maps it back. Valid UTF-8 never decodes to a
// surrogate, so the mapping is lossless in both directions.

import { readFileSync } from 'node:fs';
import { GO_LOWER_RUNS, GO_PRINT_RANGES } from './unicode-go.ts';

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * utf8.DecodeRune at b[i]: [rune, width]; an invalid or short sequence is
 * [0xfffd, 1], as Go decodes it (a valid U+FFFD is [0xfffd, 3]).
 */
export function decodeRune(b: Uint8Array, i: number): [number, number] {
  const c0 = b[i]!;
  if (c0 < 0x80) return [c0, 1];
  const need = c0 >= 0xc2 && c0 <= 0xdf ? 2 : c0 >= 0xe0 && c0 <= 0xef ? 3 : c0 >= 0xf0 && c0 <= 0xf4 ? 4 : 0;
  if (need === 0 || i + need > b.length) return [0xfffd, 1];
  let lo = 0x80;
  let hi = 0xbf;
  if (c0 === 0xe0) lo = 0xa0;
  else if (c0 === 0xed) hi = 0x9f;
  else if (c0 === 0xf0) lo = 0x90;
  else if (c0 === 0xf4) hi = 0x8f;
  const c1 = b[i + 1]!;
  if (c1 < lo || c1 > hi) return [0xfffd, 1];
  let r = need === 2 ? c0 & 0x1f : need === 3 ? c0 & 0x0f : c0 & 0x07;
  r = (r << 6) | (c1 & 0x3f);
  for (let k = 2; k < need; k++) {
    const c = b[i + k]!;
    if (c < 0x80 || c > 0xbf) return [0xfffd, 1];
    r = (r << 6) | (c & 0x3f);
  }
  return [r, need];
}

/** Bytes → string, invalid bytes as lone surrogates U+DC80–U+DCFF. */
export function decodeGoString(b: Uint8Array): string {
  try {
    return strict.decode(b);
  } catch {
    // fall through to the byte-wise decoder
  }
  let out = '';
  for (let i = 0; i < b.length;) {
    const [r, w] = decodeRune(b, i);
    out += b[i]! >= 0x80 && w === 1 ? String.fromCharCode(0xdc00 + b[i]!) : String.fromCodePoint(r);
    i += w;
  }
  return out;
}

/**
 * Bytes as Go reads them rune by rune (utf8.DecodeRune): each byte that does
 * not start a valid sequence is one U+FFFD — what encoding/json writes for a
 * Go string's invalid bytes, and what json.Unmarshal stores for them. (A
 * WHATWG TextDecoder writes one U+FFFD per maximal invalid subpart instead.)
 */
export function goDecodeUTF8(b: Uint8Array): string {
  try {
    return strict.decode(b);
  } catch {
    // fall through to the rune-wise decoder
  }
  let out = '';
  for (let i = 0; i < b.length;) {
    const [r, w] = decodeRune(b, i);
    out += String.fromCodePoint(r);
    i += w;
  }
  return out;
}

/** fmt's %.Ns on bytes: the first n runes (an invalid byte is one rune), bytes kept. */
export function truncateRunes(b: Uint8Array, n: number): Uint8Array {
  let i = 0;
  for (let runes = 0; i < b.length && runes < n; runes++) i += decodeRune(b, i)[1];
  return b.subarray(0, i);
}

const SURROGATE = /[\ud800-\udfff]/;

/** String → bytes: the inverse of decodeGoString (any other lone surrogate encodes as U+FFFD, Go's []byte(string) of a RuneError). */
export function encodeGoString(s: string): Buffer {
  if (!SURROGATE.test(s)) return Buffer.from(s, 'utf8');
  const parts: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        pushUTF8(parts, 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00));
        i++;
        continue;
      }
    }
    if (c >= 0xdc80 && c <= 0xdcff) {
      parts.push(c - 0xdc00);
      continue;
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      pushUTF8(parts, 0xfffd);
      continue;
    }
    pushUTF8(parts, c);
  }
  return Buffer.from(parts);
}

function pushUTF8(out: number[], cp: number): void {
  if (cp < 0x80) out.push(cp);
  else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
  else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
}

/** A Go path string as the bytes node:fs should see (an escaped invalid byte stays that byte). */
export function fsPath(p: string): Buffer {
  return encodeGoString(p);
}

/** os.ReadFile + string(raw): the file's bytes as a Go string (throws the fs error). */
export function readGoText(path: string): string {
  return decodeGoString(readFileSync(fsPath(path)));
}

/** len(s) in Go: the UTF-8 byte length (an escaped invalid byte counts 1). */
export function goLen(s: string): number {
  return encodeGoString(s).length;
}

/** unicode.IsSpace. */
export function isGoSpace(cp: number): boolean {
  if (cp <= 0xff) {
    return cp === 0x20 || (cp >= 0x09 && cp <= 0x0d) || cp === 0x85 || cp === 0xa0;
  }
  return cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x2028 || cp === 0x2029 || cp === 0x202f || cp === 0x205f || cp === 0x3000;
}

/** strings.TrimSpace (Go's space set: no U+FEFF, but U+0085). */
export function trimSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end) {
    const cp = s.codePointAt(start)!;
    if (!isGoSpace(cp)) break;
    start += cp > 0xffff ? 2 : 1;
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (!isGoSpace(c)) break; // every Go space is a BMP code point
    end--;
  }
  return s.slice(start, end);
}

/** strings.TrimRight(s, cutset) for an ASCII cutset. */
export function trimRightASCII(s: string, cutset: string): string {
  let end = s.length;
  while (end > 0 && cutset.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

/** strings.Fields: the runs of non-space characters. */
export function fields(s: string): string[] {
  return s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/).filter((x) => x !== '');
}

/** strings.ContainsAny. */
export function containsAny(s: string, chars: string): boolean {
  for (const c of chars) if (s.includes(c)) return true;
  return false;
}

/** unicode.ToLower for every rune it changes (Go's table, unicode-go.ts). */
const GO_LOWER: ReadonlyMap<number, number> = (() => {
  const m = new Map<number, number>();
  for (let i = 0; i < GO_LOWER_RUNS.length; i += 4) {
    const [start, count, stride, delta] = GO_LOWER_RUNS.slice(i, i + 4) as [number, number, number, number];
    for (let k = 0; k < count; k++) m.set(start + k * stride, start + k * stride + delta);
  }
  return m;
})();

/**
 * strings.ToLower: unicode.ToLower rune by rune (Go 1.26's simple case
 * mapping, Unicode 15.0.0, whatever the JS engine's Unicode version). Like
 * Go's strings.Map, an invalid byte (an escaped lone surrogate) comes out as
 * U+FFFD.
 */
export function goToLower(s: string): string {
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      out += '\ufffd';
      continue;
    }
    const lower = GO_LOWER.get(cp);
    out += lower === undefined ? ch : String.fromCodePoint(lower);
  }
  return out;
}

/** strconv.IsPrint (Go 1.26's table above U+00FF, unicode-go.ts). */
export function isGoPrint(cp: number): boolean {
  if (cp <= 0xff) {
    if (cp >= 0x20 && cp <= 0x7e) return true;
    if (cp >= 0xa1 && cp <= 0xff) return cp !== 0xad;
    return false;
  }
  // binary search for the last range whose lo <= cp
  let lo = 0;
  let hi = GO_PRINT_RANGES.length / 2 - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (GO_PRINT_RANGES[2 * mid]! <= cp) lo = mid;
    else hi = mid - 1;
  }
  return GO_PRINT_RANGES[2 * lo]! <= cp && cp <= GO_PRINT_RANGES[2 * lo + 1]!;
}

const HEX = '0123456789abcdef';

/** strconv.Quote (= fmt's %q of a string). */
export function goQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (cp >= 0xdc80 && cp <= 0xdcff) {
      // an escaped invalid byte: Go prints it \xNN
      const b = cp - 0xdc00;
      out += '\\x' + HEX[b >> 4]! + HEX[b & 15]!;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp === 0x22 || cp === 0x5c) {
      out += '\\' + String.fromCharCode(cp);
      continue;
    }
    if (isGoPrint(cp)) {
      out += String.fromCodePoint(cp);
      continue;
    }
    switch (cp) {
      case 0x07: out += '\\a'; continue;
      case 0x08: out += '\\b'; continue;
      case 0x0c: out += '\\f'; continue;
      case 0x0a: out += '\\n'; continue;
      case 0x0d: out += '\\r'; continue;
      case 0x09: out += '\\t'; continue;
      case 0x0b: out += '\\v'; continue;
    }
    if (cp < 0x20 || cp === 0x7f) {
      out += '\\x' + HEX[cp >> 4]! + HEX[cp & 15]!;
    } else if (cp < 0x10000) {
      out += '\\u' + hexPad(cp, 4);
    } else {
      out += '\\U' + hexPad(cp, 8);
    }
  }
  return out + '"';
}

function hexPad(n: number, w: number): string {
  return n.toString(16).padStart(w, '0');
}

/** Go's string order (sort.Strings, map-key order): by UTF-8 bytes, i.e. by code point. */
export function compareGo(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      const xs = x >= 0xd800 && x <= 0xdfff;
      const ys = y >= 0xd800 && y <= 0xdfff;
      if (xs !== ys) return xs ? 1 : -1; // a supplementary code point sorts after every BMP one
      return x - y;
    }
  }
  return a.length - b.length;
}

/** sort.Strings on a copy. */
export function sortedGo(list: Iterable<string>): string[] {
  return [...list].sort(compareGo);
}

/** fmt's %v of a []string: "[a b c]". */
export function goList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/** fmt's %-<width>s: s padded with spaces to width runes. */
export function padRunes(s: string, width: number): string {
  const n = [...s].length;
  return n >= width ? s : s + ' '.repeat(width - n);
}
