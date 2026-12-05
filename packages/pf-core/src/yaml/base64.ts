// base64.ts — base64.StdEncoding.DecodeString, which yaml.v3 v3.0.1 uses
// for !!binary scalars (polyforge#286 dev.29 B1). Ported from Go 1.26's
// src/encoding/base64/base64.go (decodeQuantum); Copyright The Go Authors,
// BSD-style license.
//
// Padded alphabet A-Z a-z 0-9 + /; '\r' and '\n' are skipped anywhere;
// the input must end on a whole quantum ("=" / "==" padding); anything
// after the padding (other than newlines) is an error. Not strict: the
// unused low bits of the last quantum may be non-zero. A character above
// 0x7F is invalid (Go sees its UTF-8 bytes, all invalid).

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

function dec(c: number): number {
  return c < 128 ? DECODE[c]! : -1;
}

/** base64.StdEncoding.DecodeString(s); null when Go returns an error. */
export function stdDecodeString(s: string): Uint8Array | null {
  const out: number[] = [];
  let si = 0;
  // Encoding.decodeQuantum, repeated until the input is consumed.
  for (;;) {
    const dbuf = [0, 0, 0, 0];
    let dlen = 4;
    let end = false;
    for (let j = 0; j < 4; j++) {
      if (si === s.length) {
        if (j === 0) return new Uint8Array(out);
        return null; // j == 1, or padding is required: CorruptInputError
      }
      const c = s.charCodeAt(si);
      si++;
      const d = dec(c);
      if (d >= 0) {
        dbuf[j] = d;
        continue;
      }
      if (c === 0x0a || c === 0x0d) {
        j--;
        continue;
      }
      if (c !== 0x3d) return null; // not '='
      // We've reached the end and there's padding
      if (j === 0 || j === 1) return null; // incorrect padding
      if (j === 2) {
        // "==" is expected, the first "=" is already consumed.
        while (si < s.length && (s[si] === '\n' || s[si] === '\r')) si++;
        if (si === s.length) return null; // not enough padding
        if (s[si] !== '=') return null; // incorrect padding
        si++;
      }
      // skip over newlines
      while (si < s.length && (s[si] === '\n' || s[si] === '\r')) si++;
      if (si < s.length) return null; // trailing garbage
      dlen = j;
      end = true;
      break;
    }
    // Convert 4x 6bit source bytes into 3 bytes
    const val = (dbuf[0]! << 18) | (dbuf[1]! << 12) | (dbuf[2]! << 6) | dbuf[3]!;
    const b0 = (val >> 16) & 0xff;
    const b1 = (val >> 8) & 0xff;
    const b2 = val & 0xff;
    if (dlen === 4) out.push(b0, b1, b2);
    else if (dlen === 3) out.push(b0, b1);
    else if (dlen === 2) out.push(b0);
    if (end) return new Uint8Array(out);
  }
}
