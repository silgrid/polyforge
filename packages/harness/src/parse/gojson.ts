// gojson.ts — the Go text and encoding/json behaviors the parse half reproduces (polyforge#286 dev.29 HX1). Internal:
// not exported from @polyforge/harness/parse.
//
//   - goTrimSpace: Go strings/bytes.TrimSpace (unicode.IsSpace; unlike String.prototype.trim it keeps U+FEFF).
//   - goTruncateBytes: Go's `s[:n]` on a string's UTF-8 bytes, as encoding/json then writes it: a multibyte character
//     cut in the middle leaves one U+FFFD per remaining byte.
//   - rawMember / rawElements: the raw JSON text of an object member / of each array element inside an already-valid
//     JSON text — what Go keeps in a json.RawMessage field (the last of duplicate keys wins, as in Go).
//   - Go-shape checks: whether Go's json.Unmarshal into a given struct succeeds (a JSON value of the wrong type for a
//     field fails the whole decode; null always fits).

const goSpace = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

/** Go strings.TrimSpace. */
export function goTrimSpace(s: string): string {
  return s.replace(goSpace, '');
}

/** Go `s[:n]` over UTF-8 bytes (s unchanged when it is no longer), with a split character's bytes as U+FFFD each. */
export function goTruncateBytes(s: string, n: number): string {
  const bytes = Buffer.from(s, 'utf8');
  if (bytes.length <= n) return s;
  let start = n;
  while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--;
  return bytes.subarray(0, start).toString('utf8') + '\ufffd'.repeat(n - start);
}

/** Go strings.Join(parts, sep) — Array.prototype.join, named for the ports' readability. */
export const goJoin = (parts: readonly string[], sep: string): string => parts.join(sep);

function skipWs(t: string, i: number): number {
  for (; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
  }
  return i;
}

function skipString(t: string, i: number): number {
  for (i++; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 0x5c) i++;
    else if (c === 0x22) return i + 1;
  }
  return i;
}

function skipValue(t: string, i: number): number {
  const c = t.charCodeAt(i);
  if (c === 0x22) return skipString(t, i);
  if (c === 0x7b || c === 0x5b) {
    let depth = 0;
    for (; i < t.length; i++) {
      const d = t.charCodeAt(i);
      if (d === 0x22) i = skipString(t, i) - 1;
      else if (d === 0x7b || d === 0x5b) depth++;
      else if (d === 0x7d || d === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return i;
  }
  for (; i < t.length; i++) {
    const d = t.charCodeAt(i);
    if (d === 0x2c || d === 0x7d || d === 0x5d || d === 0x20 || d === 0x09 || d === 0x0a || d === 0x0d) break;
  }
  return i;
}

/** The raw text of member `key` of the JSON object `text` (the last one when duplicated); undefined when absent. */
export function rawMember(text: string | undefined, key: string): string | undefined {
  if (text === undefined) return undefined;
  let i = skipWs(text, 0);
  if (text.charCodeAt(i) !== 0x7b) return undefined;
  let found: string | undefined;
  i = skipWs(text, i + 1);
  while (i < text.length && text.charCodeAt(i) === 0x22) {
    const keyEnd = skipString(text, i);
    const token = text.slice(i, keyEnd);
    const name = token.includes('\\') ? JSON.parse(token) as string : token.slice(1, -1);
    i = skipWs(text, skipWs(text, keyEnd) + 1);
    const valueEnd = skipValue(text, i);
    if (name === key) found = text.slice(i, valueEnd);
    i = skipWs(text, valueEnd);
    if (text.charCodeAt(i) === 0x2c) i = skipWs(text, i + 1);
  }
  return found;
}

/** The raw texts of the elements of the JSON array `text`; undefined when it is not an array. */
export function rawElements(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  let i = skipWs(text, 0);
  if (text.charCodeAt(i) !== 0x5b) return undefined;
  const out: string[] = [];
  i = skipWs(text, i + 1);
  while (i < text.length && text.charCodeAt(i) !== 0x5d) {
    const end = skipValue(text, i);
    out.push(text.slice(i, end));
    i = skipWs(text, end);
    if (text.charCodeAt(i) === 0x2c) i = skipWs(text, i + 1);
  }
  return out;
}

// ---- Go-shape checks ----

/** A Go field type, as far as json.Unmarshal's type check goes. */
export type GoKind =
  | 'string' | 'bool' | 'int' | 'float' | 'raw'
  | { struct: GoShape } | { slice: GoKind } | { map: GoKind };

/** A Go struct: its JSON field names and types (fields not listed are ignored, as Go ignores unknown keys). */
export type GoShape = Readonly<Record<string, GoKind>>;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Whether Go's json.Unmarshal of `value` into a field of `kind` raises no error (null fits every kind). */
export function goFits(value: unknown, kind: GoKind): boolean {
  if (value === null || kind === 'raw') return true;
  switch (kind) {
    case 'string': return typeof value === 'string';
    case 'bool': return typeof value === 'boolean';
    // Go int64: an integral number in range (a literal with a fraction or an exponent, 1.0 or 1e3, also fails in Go but
    // parses to the same JS number: claude and pi never write one).
    case 'int': return typeof value === 'number' && Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63;
    case 'float': return typeof value === 'number';
  }
  if ('struct' in kind) return goShapeFits(value, kind.struct);
  if ('slice' in kind) return Array.isArray(value) && value.every(item => goFits(item, kind.slice));
  return isObject(value) && Object.values(value).every(item => goFits(item, kind.map));
}

/** Whether Go's json.Unmarshal of `value` into a struct of `shape` raises no error. */
export function goShapeFits(value: unknown, shape: GoShape): boolean {
  if (value === null) return true;
  if (!isObject(value)) return false;
  for (const [key, kind] of Object.entries(shape)) {
    if (Object.hasOwn(value, key) && !goFits(value[key], kind)) return false;
  }
  return true;
}
