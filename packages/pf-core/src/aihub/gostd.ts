// gostd.ts — the pieces of Go's standard library the AIHub client's wire
// bytes depend on (polyforge#286 dev.29 B3): net/url escaping, Values.Encode,
// the request URI http.NewRequest + URL.RequestURI put on the wire, URL
// reference resolution (redirects), textproto's canonical header keys,
// time.Duration.String and fmt's %.Ns precision. A Go string is bytes: the
// escaping functions work on a JS string's UTF-8 bytes and unescaping
// answers bytes (a decoded escape need not be UTF-8).
// conformance/tables/aihubclient-vectors.json pins them against Go.

/** net/url's encoding modes (the ones the client uses). */
const Mode = { Path: 0, PathSegment: 1, QueryComponent: 2, Fragment: 3 } as const;
type Mode = (typeof Mode)[keyof typeof Mode];

function shouldEscape(c: number, mode: Mode): boolean {
  if ((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)) return false;
  switch (c) {
    case 0x2d: // - _ . ~
    case 0x5f:
    case 0x2e:
    case 0x7e:
      return false;
    case 0x24: // $ & + , / : ; = ? @
    case 0x26:
    case 0x2b:
    case 0x2c:
    case 0x2f:
    case 0x3a:
    case 0x3b:
    case 0x3d:
    case 0x3f:
    case 0x40:
      switch (mode) {
        case Mode.Path:
          return c === 0x3f;
        case Mode.PathSegment:
          return c === 0x2f || c === 0x3b || c === 0x2c || c === 0x3f;
        case Mode.QueryComponent:
          return true;
        case Mode.Fragment:
          return false;
      }
  }
  if (mode === Mode.Fragment && (c === 0x21 || c === 0x28 || c === 0x29 || c === 0x2a)) return false;
  return true;
}

const HEX = '0123456789ABCDEF';

function utf8Bytes(s: string | Uint8Array): Uint8Array {
  return typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
}

function escape(s: string | Uint8Array, mode: Mode): string {
  let out = '';
  for (const c of utf8Bytes(s)) {
    if (!shouldEscape(c, mode)) out += String.fromCharCode(c);
    else if (c === 0x20 && mode === Mode.QueryComponent) out += '+';
    else out += '%' + HEX[c >> 4] + HEX[c & 15];
  }
  return out;
}

const isHex = (c: number | undefined): boolean =>
  c !== undefined && ((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46));
const unhex = (c: number): number => (c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x61 + 10);

/** net/url's EscapeError: an invalid %-escape. */
export class URLEscapeError extends Error {
  constructor(bad: Uint8Array) {
    super(`invalid URL escape ${JSON.stringify(Buffer.from(bad).toString('latin1'))}`);
    this.name = 'URLEscapeError';
  }
}

function unescape(s: string | Uint8Array, mode: Mode): Buffer {
  const b = utf8Bytes(s);
  const out: number[] = [];
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c === 0x25) {
      if (i + 2 >= b.length || !isHex(b[i + 1]) || !isHex(b[i + 2])) throw new URLEscapeError(b.subarray(i, i + 3));
      out.push((unhex(b[i + 1]!) << 4) | unhex(b[i + 2]!));
      i += 2;
    } else if (c === 0x2b && mode === Mode.QueryComponent) out.push(0x20);
    else out.push(c);
  }
  return Buffer.from(out);
}

/** url.PathEscape: s escaped as one path segment. */
export function pathEscape(s: string | Uint8Array): string {
  return escape(s, Mode.PathSegment);
}

/** url.QueryEscape: s escaped for a query component (space as +). */
export function queryEscape(s: string | Uint8Array): string {
  return escape(s, Mode.QueryComponent);
}

/** url.PathUnescape: the bytes; throws URLEscapeError on a malformed escape. */
export function pathUnescape(s: string | Uint8Array): Buffer {
  return unescape(s, Mode.PathSegment);
}

/** url.QueryUnescape: the bytes (+ as space); throws URLEscapeError on a malformed escape. */
export function queryUnescape(s: string | Uint8Array): Buffer {
  return unescape(s, Mode.QueryComponent);
}

/** sort.Strings order: byte-wise UTF-8, i.e. code point order. */
function compareGoStrings(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** url.Values: Set replaces, Add appends; Encode sorts the keys and keeps each key's value order. */
export class GoValues {
  readonly #m = new Map<string, string[]>();
  set(k: string, v: string): this {
    this.#m.set(k, [v]);
    return this;
  }
  add(k: string, v: string): this {
    const vs = this.#m.get(k);
    if (vs) vs.push(v);
    else this.#m.set(k, [v]);
    return this;
  }
  encode(): string {
    const parts: string[] = [];
    for (const k of [...this.#m.keys()].sort(compareGoStrings)) {
      const ke = queryEscape(k) + '=';
      for (const v of this.#m.get(k)!) parts.push(ke + queryEscape(v));
    }
    return parts.join('&');
  }
}

/** validEncoded: whether s is a valid escaped path (RFC 3986 pchar plus Go's leniencies). */
function validEncoded(s: string): boolean {
  for (const c of Buffer.from(s, 'utf8')) {
    if ('!$&\'()*+,;=:@[]%'.includes(String.fromCharCode(c))) continue;
    if (shouldEscape(c, Mode.Path)) return false;
  }
  return true;
}

/** The parts of a URL the client's requests need, as net/url parses them. */
export interface GoURL {
  /** lower-cased scheme */
  scheme: string;
  /** the authority as written: [userinfo@]host[:port] */
  authority: string;
  /** host[:port] (url.URL.Host) */
  host: string;
  /** the host name without port and brackets (url.URL.Hostname()) */
  hostname: string;
  port: string;
  /** the path as written (escaped) */
  rawPath: string;
  forceQuery: boolean;
  rawQuery: string;
  /** the fragment as written, without '#'; null when there is none */
  rawFragment: string | null;
}

/** url.URL.EscapedPath. */
export function escapedPath(u: GoURL): string {
  return validEncoded(u.rawPath) ? u.rawPath : escape(unescape(u.rawPath, Mode.Path), Mode.Path);
}

/** url.URL.RequestURI: what the request line carries. */
export function requestURI(u: GoURL): string {
  let r = escapedPath(u) || '/';
  if (u.forceQuery || u.rawQuery !== '') r += '?' + u.rawQuery;
  return r;
}

/** url.URL.String (enough of it for a Referer). */
export function urlString(u: GoURL): string {
  let r = u.scheme ? u.scheme + ':' : '';
  if (u.authority || u.scheme) r += '//' + u.authority;
  const p = escapedPath(u);
  if (p !== '' && p[0] !== '/' && u.host !== '') r += '/';
  r += p;
  if (u.forceQuery || u.rawQuery !== '') r += '?' + u.rawQuery;
  if (u.rawFragment) r += '#' + escape(unescape(u.rawFragment, Mode.Fragment), Mode.Fragment);
  return r;
}

function splitHost(authority: string): { host: string; hostname: string; port: string } {
  const at = authority.lastIndexOf('@');
  const host = at >= 0 ? authority.slice(at + 1) : authority;
  let hostname = host;
  let port = '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    hostname = host.slice(1, end < 0 ? undefined : end);
    if (end >= 0 && host[end + 1] === ':') port = host.slice(end + 2);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon >= 0) {
      hostname = host.slice(0, colon);
      port = host.slice(colon + 1);
    }
  }
  return { host, hostname, port };
}

/**
 * url.Parse of an absolute request URL (http.NewRequest): a control byte is
 * refused, the fragment is cut off (a malformed escape in it refused), the
 * query kept as written, the path's escapes validated. Throws on what Go
 * refuses.
 */
export function parseURL(raw: string): GoURL {
  for (const c of Buffer.from(raw, 'utf8')) if (c < 0x20 || c === 0x7f) throw new Error('net/url: invalid control character in URL');
  const hash = raw.indexOf('#');
  const rest0 = hash >= 0 ? raw.slice(0, hash) : raw;
  const rawFragment = hash >= 0 ? raw.slice(hash + 1) : null;
  if (rawFragment) unescape(rawFragment, Mode.Fragment);
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest0);
  if (!m) throw new Error(`parse ${JSON.stringify(rest0)}: missing protocol scheme`);
  let rest = rest0.slice(m[0].length);
  let forceQuery = false;
  let rawQuery = '';
  if (rest.endsWith('?') && rest.indexOf('?') === rest.length - 1) {
    forceQuery = true;
    rest = rest.slice(0, -1);
  } else {
    const q = rest.indexOf('?');
    if (q >= 0) {
      rawQuery = rest.slice(q + 1);
      rest = rest.slice(0, q);
    }
  }
  let authority = '';
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2);
    authority = slash >= 0 ? rest.slice(2, slash) : rest.slice(2);
    rest = slash >= 0 ? rest.slice(slash) : '';
  }
  unescape(rest, Mode.Path);
  return { scheme: m[1]!.toLowerCase(), authority, ...splitHost(authority), rawPath: rest, forceQuery, rawQuery, rawFragment };
}

/** resolvePath: RFC 3986 merge and dot-segment removal, as net/url writes it. */
function resolvePath(base: string, ref: string): string {
  let full: string;
  if (ref === '') full = base;
  else if (ref[0] !== '/') full = base.slice(0, base.lastIndexOf('/') + 1) + ref;
  else full = ref;
  if (full === '') return '';
  let dst = '/';
  let first = true;
  let elem = '';
  let remaining = full;
  let found = true;
  while (found) {
    const i = remaining.indexOf('/');
    found = i >= 0;
    elem = found ? remaining.slice(0, i) : remaining;
    remaining = found ? remaining.slice(i + 1) : '';
    if (elem === '.') {
      first = false;
      continue;
    }
    if (elem === '..') {
      const str = dst.slice(1);
      const index = str.lastIndexOf('/');
      dst = '/';
      if (index === -1) first = true;
      else dst += str.slice(0, index);
    } else {
      if (!first) dst += '/';
      dst += elem;
      first = false;
    }
  }
  if (elem === '.' || elem === '..') dst += '/';
  return dst.length > 1 && dst[1] === '/' ? dst.slice(1) : dst;
}

/**
 * url.URL.Parse(ref) on a request URL: the Location of a redirect resolved
 * against the URL it answered. Throws where Go's parse of ref fails.
 */
export function resolveReference(base: GoURL, ref: string): GoURL {
  for (const c of Buffer.from(ref, 'utf8')) if (c < 0x20 || c === 0x7f) throw new Error('net/url: invalid control character in URL');
  const hash = ref.indexOf('#');
  let rest = hash >= 0 ? ref.slice(0, hash) : ref;
  const rawFragment = hash >= 0 ? ref.slice(hash + 1) : null;
  if (rawFragment) unescape(rawFragment, Mode.Fragment);
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (rest.startsWith(':')) throw new Error('missing protocol scheme');
  const scheme = m ? m[1]!.toLowerCase() : '';
  if (m) rest = rest.slice(m[0].length);
  let forceQuery = false;
  let rawQuery = '';
  if (rest.endsWith('?') && rest.indexOf('?') === rest.length - 1) {
    forceQuery = true;
    rest = rest.slice(0, -1);
  } else {
    const q = rest.indexOf('?');
    if (q >= 0) {
      rawQuery = rest.slice(q + 1);
      rest = rest.slice(0, q);
    }
  }
  if (!rest.startsWith('/') && !scheme && (rest.split('/')[0] ?? '').includes(':')) throw new Error('first path segment in URL cannot contain colon');
  let authority: string | null = null;
  if (rest.startsWith('//') && (scheme !== '' || !rest.startsWith('///'))) {
    const slash = rest.indexOf('/', 2);
    authority = slash >= 0 ? rest.slice(2, slash) : rest.slice(2);
    rest = slash >= 0 ? rest.slice(slash) : '';
  }
  unescape(rest, Mode.Path);
  const refPath = validEncoded(rest) ? rest : escape(unescape(rest, Mode.Path), Mode.Path);
  if (scheme !== '' || (authority !== null && authority !== '')) {
    const a = authority ?? '';
    return { scheme: scheme || base.scheme, authority: a, ...splitHost(a), rawPath: resolvePath(refPath, ''), forceQuery, rawQuery, rawFragment };
  }
  let q = rawQuery;
  let fq = forceQuery;
  let frag = rawFragment;
  if (rest === '' && !forceQuery && rawQuery === '') {
    q = base.rawQuery;
    fq = false;
    if (!rawFragment) frag = base.rawFragment;
  }
  return { ...base, rawPath: resolvePath(escapedPath(base), refPath), forceQuery: fq, rawQuery: q, rawFragment: frag };
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** textproto.CanonicalMIMEHeaderKey: "x-pf-profile" → "X-Pf-Profile"; a key with a non-token byte stays as is. */
export function canonicalHeaderKey(k: string): string {
  if (!TOKEN.test(k)) return k;
  let upper = true;
  let out = '';
  for (const ch of k) {
    out += upper ? ch.toUpperCase() : ch.toLowerCase();
    upper = ch === '-';
  }
  return out;
}

/** time.Duration(ns).String(). */
export function durationString(ns: bigint): string {
  const d = BigInt.asIntN(64, ns);
  const neg = d < 0n;
  let u = neg ? -d : d;
  let out: string;
  if (u < 1_000_000_000n) {
    if (u === 0n) return '0s';
    if (u < 1_000n) out = u.toString() + 'ns';
    else if (u < 1_000_000n) out = fmtFrac(u, 3) + 'µs';
    else out = fmtFrac(u, 6) + 'ms';
  } else {
    const frac = fraction(u % 1_000_000_000n, 9);
    u /= 1_000_000_000n;
    out = (u % 60n).toString() + frac + 's';
    u /= 60n;
    if (u > 0n) {
      out = (u % 60n).toString() + 'm' + out;
      u /= 60n;
      if (u > 0n) out = u.toString() + 'h' + out;
    }
  }
  return (neg ? '-' : '') + out;
}

/** ".ddd" with trailing zeros dropped, "" for a zero fraction (Go's fmtFrac). */
function fraction(v: bigint, prec: number): string {
  const f = v.toString().padStart(prec, '0').replace(/0+$/, '');
  return f ? '.' + f : '';
}

/** v / 10^prec with its fraction (Go's fmtFrac + fmtInt). */
function fmtFrac(v: bigint, prec: number): string {
  const p = 10n ** BigInt(prec);
  return (v / p).toString() + fraction(v % p, prec);
}

/** fmt's %.Ns on bytes: the first n runes (Go's utf8 decoding: an invalid byte is one rune), bytes kept. */
export function truncateRunes(b: Uint8Array, n: number): Uint8Array {
  let i = 0;
  let runes = 0;
  while (i < b.length && runes < n) {
    i += runeLen(b, i);
    runes++;
  }
  return b.subarray(0, i);
}

/** The byte length of the rune at b[i] as utf8.DecodeRune reads it (1 for an invalid byte). */
function runeLen(b: Uint8Array, i: number): number {
  const c = b[i]!;
  if (c < 0x80) return 1;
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
  if (size === 0 || i + size > b.length) return 1;
  if (b[i + 1]! < lo || b[i + 1]! > hi) return 1;
  for (let k = 2; k < size; k++) if (b[i + k]! < 0x80 || b[i + k]! > 0xbf) return 1;
  return size;
}
