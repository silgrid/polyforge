// gotext.ts — the Go string handling the capsule readers, the AIHub client
// and machinesign share (polyforge#286 dev.29 B3): a Go string is bytes,
// and what Go makes of them has to be what TS makes of them.

/** unicode.IsSpace's runes: Latin-1's six ASCII spaces, U+0085, U+00A0, and White_Space above. */
const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const TRIM = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'gu');

/** strings.TrimSpace: leading and trailing unicode.IsSpace runes cut (U+FEFF is not one). */
export function goTrimSpace(s: string): string {
  return s.replace(TRIM, '');
}

/**
 * Bytes as Go reads them rune by rune (utf8.DecodeRune): each byte that does
 * not start a valid sequence is one U+FFFD — what encoding/json writes for a
 * Go string's invalid bytes, and what json.Unmarshal stores for them. (A
 * WHATWG TextDecoder writes one U+FFFD per maximal invalid subpart instead.)
 */
export function goDecodeUTF8(b: Uint8Array): string {
  let out = '';
  let i = 0;
  let start = 0;
  const n = b.length;
  const flush = (end: number) => {
    if (end > start) out += Buffer.from(b.buffer, b.byteOffset + start, end - start).toString('utf8');
  };
  while (i < n) {
    const c = b[i]!;
    if (c < 0x80) {
      i++;
      continue;
    }
    let size = 0;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) size = 2;
    else if (c >= 0xe0 && c <= 0xef) {
      size = 3;
      if (c === 0xe0) lo = 0xa0;
      else if (c === 0xed) hi = 0x9f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      size = 4;
      if (c === 0xf0) lo = 0x90;
      else if (c === 0xf4) hi = 0x8f;
    }
    let ok = size > 0 && i + size <= n;
    if (ok) {
      const c1 = b[i + 1]!;
      ok = c1 >= lo && c1 <= hi;
      for (let k = 2; ok && k < size; k++) ok = b[i + k]! >= 0x80 && b[i + k]! <= 0xbf;
    }
    if (ok) {
      i += size;
      continue;
    }
    flush(i);
    out += '�';
    i++;
    start = i;
  }
  flush(n);
  return out;
}

/** The UTF-8 bytes of a JS string (a lone surrogate as U+FFFD's bytes, as Go has no such string). */
export function utf8(s: string): Buffer {
  return Buffer.from(s, 'utf8');
}
