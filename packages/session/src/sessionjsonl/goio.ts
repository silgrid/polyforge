// goio.ts — the Go encoding/json behaviours the context fold still shares
// (polyforge#286 dev.29 D3a; internal to sessionjsonl, not exported from a
// module index): the decoded-string fix and a map[string]json.RawMessage's
// value under a key, plus the int64 arithmetic the token counts keep.

import { GoRawJSON } from '../../../kernel/src/index.ts';

// ---- Go strings -------------------------------------------------------------
//
// A Go string is bytes. A JSON string *decoded* from B2's lossless Go string
// (an invalid UTF-8 byte b is the lone surrogate U+DC00+b) is what
// encoding/json makes of it: each invalid byte one U+FFFD.

const ESCAPED_BYTE = /(?<![\ud800-\udbff])[\udc80-\udcff]/g;

/** A string json.Unmarshal decoded from lossless Go text: each escaped invalid byte becomes U+FFFD, as Go's decoder writes it. */
export function fixDecoded(s: string): string {
  return s.replace(ESCAPED_BYTE, '�');
}

// ---- encoding/json ----------------------------------------------------------

/** A map[string]json.RawMessage's value under key (own keys only), as Go's index answers it. */
export function rawOf(m: Readonly<Record<string, GoRawJSON>> | null | undefined, key: string): GoRawJSON | undefined {
  return m && Object.hasOwn(m, key) ? m[key] : undefined;
}

// ---- int64 ------------------------------------------------------------------

/** int64 two's-complement wrap of an exact integer. */
export function int64(b: bigint): bigint {
  return BigInt.asIntN(64, b);
}

/** A Go integer as the TS value carries it: a number when it is safe, else the bigint. */
export function goInt(b: bigint): number | bigint {
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/** int64(f) of a float64, as amd64's CVTTSD2SI answers it (out of range or NaN: math.MinInt64). */
export function int64OfFloat(f: number): bigint {
  if (!Number.isFinite(f) || f >= 2 ** 63 || f < -(2 ** 63)) return -(2n ** 63n);
  return BigInt(Math.trunc(f));
}
