// goquote.ts — Go's strconv.Quote (the `%q` and `%#v` of a string in
// fmt), for messages the TS pf must render byte for byte as the Go pf
// (polyforge#286 dev.29 B1). A rune is kept when strconv.IsPrint holds
// (letters, marks, numbers, punctuation, symbols and U+0020); `"` and `\`
// are backslashed; \a \b \f \n \r \t \v are short escapes; any other rune
// below U+0020 or U+007F is \xNN, below U+10000 \uNNNN, else \UNNNNNNNN.
// A lone UTF-16 surrogate (no Go string holds one) is written as U+FFFD
// would be: kept, since U+FFFD is a symbol.
// Known gap: IsPrint is judged by Node's Unicode tables, Go 1.26's are
// Unicode 15.0 — a rune assigned after 15.0 is kept here, escaped by Go.

const PRINT = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
const HEX = '0123456789abcdef';

function hex(n: number, width: number): string {
  let s = '';
  for (let shift = (width - 1) * 4; shift >= 0; shift -= 4) s += HEX[(n >> shift) & 15];
  return s;
}

/** strconv.IsPrint. */
export function isPrint(r: number): boolean {
  if (r === 0x20) return true;
  if (r < 0x20 || r === 0x7f) return false;
  if (r < 0x7f) return true;
  return PRINT.test(String.fromCodePoint(r));
}

/** strconv.Quote: a Go double-quoted string literal of s. */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    let r = ch.codePointAt(0)!;
    if (r >= 0xd800 && r <= 0xdfff) r = 0xfffd;
    if (r === 0x22 || r === 0x5c) {
      out += '\\' + String.fromCodePoint(r);
      continue;
    }
    if (isPrint(r)) {
      out += String.fromCodePoint(r);
      continue;
    }
    switch (r) {
      case 0x07: out += '\\a'; continue;
      case 0x08: out += '\\b'; continue;
      case 0x0c: out += '\\f'; continue;
      case 0x0a: out += '\\n'; continue;
      case 0x0d: out += '\\r'; continue;
      case 0x09: out += '\\t'; continue;
      case 0x0b: out += '\\v'; continue;
    }
    if (r < 0x20 || r === 0x7f) out += '\\x' + hex(r, 2);
    else if (r < 0x10000) out += '\\u' + hex(r, 4);
    else out += '\\U' + hex(r, 8);
  }
  return out + '"';
}
