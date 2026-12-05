// url.ts — Go 1.26's net/url as the TS pf needs it (polyforge#286 dev.29
// B2/B3; one file since dev.30 GOSTD), ported from net/url/url.go and
// net/netip's ParseAddr; Copyright The Go Authors, BSD-style license. Pinned
// by conformance/tables/b2-gocompat-vectors.json (url) and
// aihubclient-vectors.json (test/gostd-vectors.test.ts, test/aihub-client.test.ts).
//
// - parseURL: url.Parse as cellcfg.NormalizeServer and the driver's
//   originKey read it — whether Parse errors, and u.Scheme, u.Host,
//   u.Hostname(), u.Port(), the unescaped u.Path.
// - parseRequestURL / resolveReference / requestURI / urlString: the raw
//   (escaped) parts of the AIHub client's request URL as http.NewRequest and
//   a redirect's Location put them on the wire.
// - escaping (PathEscape, QueryEscape, their unescapes, Values.Encode).
//
// Go works on bytes: a string is turned into a byte string (one char per
// byte, text.ts's surrogate escape included), handled with Go's byte logic,
// and the answers decoded back the same way, so a percent-escape that yields
// invalid UTF-8 in the host comes back escaped. The module's go.mod says go
// 1.26, so urlstrictcolons is on: an http or https host with more than one
// colon (outside brackets) is an error; other schemes split the port at the
// last colon. (A GODEBUG=urlstrictcolons=0 override is not modelled.)

import { decodeGoString, encodeGoString, goQuote } from './text.ts';

/** net/url's encoding modes. */
const Mode = { Path: 1, PathSegment: 2, Host: 3, Zone: 4, UserPassword: 5, QueryComponent: 6, Fragment: 7 } as const;
type Mode = (typeof Mode)[keyof typeof Mode];

/** A Go string's bytes as a byte string (one char per byte). */
function toBytes(s: string | Uint8Array): string {
  return (typeof s === 'string' ? encodeGoString(s) : Buffer.from(s)).toString('latin1');
}

function fromBytes(s: string): string {
  return decodeGoString(Buffer.from(s, 'latin1'));
}

const isAlpha = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const ishex = (c: string | undefined): boolean => c !== undefined && (isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));
const unhex = (c: string): number => parseInt(c, 16);

/** Go's shouldEscape(c, mode) for the byte c. */
function shouldEscape(c: number, mode: Mode): boolean {
  if ((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39)) return false;
  const ch = String.fromCharCode(c);
  if ((mode === Mode.Host || mode === Mode.Zone) && "!$&'()*+,;=:[]<>\"".includes(ch)) return false;
  if ('-_.~'.includes(ch)) return false;
  if ('$&+,/:;=?@'.includes(ch)) {
    switch (mode) {
      case Mode.Path:
        return ch === '?';
      case Mode.PathSegment:
        return ch === '/' || ch === ';' || ch === ',' || ch === '?';
      case Mode.UserPassword:
        return ch === '@' || ch === '/' || ch === '?' || ch === ':';
      case Mode.QueryComponent:
        return true;
      case Mode.Fragment:
        return false;
    }
  }
  if (mode === Mode.Fragment && '!()*'.includes(ch)) return false;
  return true;
}

/** Go's escape over a byte string. */
function escape(b: string, mode: Mode): string {
  const HEX = '0123456789ABCDEF';
  let out = '';
  for (let i = 0; i < b.length; i++) {
    const c = b.charCodeAt(i);
    if (!shouldEscape(c, mode)) out += b[i];
    else if (c === 0x20 && mode === Mode.QueryComponent) out += '+';
    else out += '%' + HEX[c >> 4] + HEX[c & 15];
  }
  return out;
}

/** Go's unescape over a byte string: the unescaped bytes, or the slice Go's EscapeError / InvalidHostError names. */
function unescape(s: string, mode: Mode): string | { bad: string } {
  let n = 0;
  let hasPlus = false;
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === '%') {
      n++;
      if (i + 2 >= s.length || !ishex(s[i + 1]) || !ishex(s[i + 2])) return { bad: s.slice(i, i + 3) };
      if (mode === Mode.Host && unhex(s[i + 1]!) < 8 && s.slice(i, i + 3) !== '%25') return { bad: s.slice(i, i + 3) };
      if (mode === Mode.Zone) {
        const v = (unhex(s[i + 1]!) << 4) | unhex(s[i + 2]!);
        if (s.slice(i, i + 3) !== '%25' && v !== 0x20 && shouldEscape(v, Mode.Host)) return { bad: s.slice(i, i + 3) };
      }
      i += 3;
    } else {
      if (c === '+') hasPlus = mode === Mode.QueryComponent;
      else if ((mode === Mode.Host || mode === Mode.Zone) && c.charCodeAt(0) < 0x80 && shouldEscape(c.charCodeAt(0), mode)) return { bad: c };
      i++;
    }
  }
  if (n === 0 && !hasPlus) return s;
  let t = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%') {
      t += String.fromCharCode((unhex(s[i + 1]!) << 4) | unhex(s[i + 2]!));
      i += 2;
    } else if (s[i] === '+' && mode === Mode.QueryComponent) {
      t += ' ';
    } else {
      t += s[i];
    }
  }
  return t;
}

/** unescape that answers null for any error. */
function unescapeOK(s: string, mode: Mode): string | null {
  const r = unescape(s, mode);
  return typeof r === 'string' ? r : null;
}

// ---------------------------------------------------------------- escaping

/** net/url's EscapeError: an invalid %-escape. */
export class URLEscapeError extends Error {
  constructor(bad: string) {
    super(`invalid URL escape ${goQuote(fromBytes(bad))}`);
    this.name = 'URLEscapeError';
  }
}

/** unescape answering the bytes; throws URLEscapeError on a malformed escape. */
function unescapeBytes(s: string | Uint8Array, mode: Mode): Buffer {
  const r = unescape(toBytes(s), mode);
  if (typeof r !== 'string') throw new URLEscapeError(r.bad);
  return Buffer.from(r, 'latin1');
}

/** url.PathEscape: s escaped as one path segment. */
export function pathEscape(s: string | Uint8Array): string {
  return escape(toBytes(s), Mode.PathSegment);
}

/** url.QueryEscape: s escaped for a query component (space as +). */
export function queryEscape(s: string | Uint8Array): string {
  return escape(toBytes(s), Mode.QueryComponent);
}

/** url.PathUnescape: the bytes; throws URLEscapeError on a malformed escape. */
export function pathUnescape(s: string | Uint8Array): Buffer {
  return unescapeBytes(s, Mode.PathSegment);
}

/** url.QueryUnescape: the bytes (+ as space); throws URLEscapeError on a malformed escape. */
export function queryUnescape(s: string | Uint8Array): Buffer {
  return unescapeBytes(s, Mode.QueryComponent);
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
    for (const k of [...this.#m.keys()].sort((a, b) => Buffer.compare(encodeGoString(a), encodeGoString(b)))) {
      const ke = queryEscape(k) + '=';
      for (const v of this.#m.get(k)!) parts.push(ke + queryEscape(v));
    }
    return parts.join('&');
  }
}

// ---------------------------------------------------------------- url.Parse

/** The fields of a parsed *url.URL the config code and the driver read. */
export interface GoURL {
  scheme: string;
  /** u.Host (unescaped) */
  host: string;
  /** u.Hostname(): the port and the IPv6 brackets stripped */
  hostname: string;
  port: string;
  /** u.Path (unescaped; "" for an opaque URL) */
  path: string;
}

/** url.Parse(raw): null when Go returns an error. */
export function parseURL(raw: string): GoURL | null {
  const b = toBytes(raw);
  const hash = b.indexOf('#');
  const u = hash < 0 ? b : b.slice(0, hash);
  const frag = hash < 0 ? '' : b.slice(hash + 1);
  const parsed = parse(u);
  if (parsed === null) return null;
  if (frag !== '' && unescapeOK(frag, Mode.Fragment) === null) return null;
  const [hostname, port] = splitHostPort(parsed.host);
  return { scheme: fromBytes(parsed.scheme), host: fromBytes(parsed.host), hostname: fromBytes(hostname), port: fromBytes(port), path: fromBytes(parsed.path) };
}

/** Go's parse(rawURL, viaRequest=false), reduced to scheme, host and path. */
function parse(raw: string): { scheme: string; host: string; path: string } | null {
  if (/[\x00-\x1f\x7f]/.test(raw)) return null; // invalid control character in URL
  if (raw === '*') return { scheme: '', host: '', path: '*' };
  const gs = getScheme(raw);
  if (gs === null) return null; // missing protocol scheme
  const scheme = gs.scheme.toLowerCase();
  let rest = gs.rest;
  if (rest.endsWith('?') && rest.indexOf('?') === rest.length - 1) {
    rest = rest.slice(0, -1);
  } else {
    const q = rest.indexOf('?');
    if (q >= 0) rest = rest.slice(0, q);
  }
  if (!rest.startsWith('/')) {
    if (scheme !== '') return { scheme, host: '', path: '' }; // opaque: no path
    const slash = rest.indexOf('/');
    const segment = slash < 0 ? rest : rest.slice(0, slash);
    if (segment.includes(':')) return null; // first path segment in URL cannot contain colon
  }
  let host = '';
  if ((scheme !== '' || !rest.startsWith('///')) && rest.startsWith('//')) {
    let authority = rest.slice(2);
    rest = '';
    const slash = authority.indexOf('/');
    if (slash >= 0) {
      rest = authority.slice(slash);
      authority = authority.slice(0, slash);
    }
    const h = parseAuthority(scheme, authority);
    if (h === null) return null;
    host = h;
  }
  const path = unescapeOK(rest, Mode.Path); // setPath
  if (path === null) return null;
  return { scheme, host, path };
}

function getScheme(raw: string): { scheme: string; rest: string } | null {
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (isAlpha(c)) continue;
    if (isDigit(c) || c === '+' || c === '-' || c === '.') {
      if (i === 0) return { scheme: '', rest: raw };
      continue;
    }
    if (c === ':') {
      if (i === 0) return null;
      return { scheme: raw.slice(0, i), rest: raw.slice(i + 1) };
    }
    return { scheme: '', rest: raw };
  }
  return { scheme: '', rest: raw };
}

/** parseAuthority: the unescaped host, or null; the userinfo is validated only. */
function parseAuthority(scheme: string, authority: string): string | null {
  const at = authority.lastIndexOf('@');
  const host = parseHost(scheme, at < 0 ? authority : authority.slice(at + 1));
  if (host === null) return null;
  if (at < 0) return host;
  const userinfo = authority.slice(0, at);
  if (!/^[A-Za-z0-9\-._:~!$&'()*+,;=%@]*$/.test(userinfo)) return null; // validUserinfo
  const colon = userinfo.indexOf(':');
  if (colon < 0) {
    if (unescapeOK(userinfo, Mode.UserPassword) === null) return null;
  } else if (unescapeOK(userinfo.slice(0, colon), Mode.UserPassword) === null || unescapeOK(userinfo.slice(colon + 1), Mode.UserPassword) === null) {
    return null;
  }
  return host;
}

function validOptionalPort(port: string): boolean {
  if (port === '') return true;
  if (port[0] !== ':') return false;
  for (let i = 1; i < port.length; i++) if (!isDigit(port[i]!)) return false;
  return true;
}

function parseHost(scheme: string, host: string): string | null {
  const open = host.lastIndexOf('[');
  if (open > 0) return null; // invalid IP-literal
  if (open === 0) {
    const close = host.lastIndexOf(']');
    if (close < 0) return null; // missing ']' in host
    const colonPort = host.slice(close + 1);
    if (!validOptionalPort(colonPort)) return null;
    const unescapedColonPort = unescapeOK(colonPort, Mode.Host);
    if (unescapedColonPort === null) return null;
    const hostname = host.slice(1, close);
    let unescapedHostname: string;
    const zoneIdx = hostname.indexOf('%25');
    if (zoneIdx >= 0) {
      const hostPart = unescapeOK(hostname.slice(0, zoneIdx), Mode.Host);
      if (hostPart === null) return null;
      const zonePart = unescapeOK(hostname.slice(zoneIdx), Mode.Zone);
      if (zonePart === null) return null;
      unescapedHostname = hostPart + zonePart;
    } else {
      const h = unescapeOK(hostname, Mode.Host);
      if (h === null) return null;
      unescapedHostname = h;
    }
    const addr = parseAddr(unescapedHostname);
    if (addr === null || addr === 4) return null; // invalid host / invalid IP-literal
    return '[' + unescapedHostname + ']' + unescapedColonPort;
  }
  let i = host.indexOf(':');
  if (i !== -1) {
    const lastColon = host.lastIndexOf(':');
    if (lastColon !== i && scheme !== 'http' && scheme !== 'https') i = lastColon;
    if (!validOptionalPort(host.slice(i))) return null; // invalid port after host
  }
  return unescapeOK(host, Mode.Host);
}

/** splitHostPort as Hostname() and Port() use it. */
function splitHostPort(hostPort: string): [string, string] {
  let host = hostPort;
  let port = '';
  const colon = host.lastIndexOf(':');
  if (colon !== -1 && validOptionalPort(host.slice(colon))) {
    port = host.slice(colon + 1);
    host = host.slice(0, colon);
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return [host, port];
}

/** netip.ParseAddr: 4 for an IPv4 address, 6 for IPv6, null on error. */
function parseAddr(s: string): 4 | 6 | null {
  for (let i = 0; i < s.length; i++) {
    switch (s[i]) {
      case '.':
        return parseIPv4Fields(s) ? 4 : null;
      case ':':
        return parseIPv6(s) ? 6 : null;
      case '%':
        return null; // missing IPv6 address
    }
  }
  return null;
}

function parseIPv4Fields(s: string): boolean {
  let val = 0;
  let pos = 0;
  let digLen = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (isDigit(c)) {
      if (digLen === 1 && val === 0) return false; // leading zero
      val = val * 10 + c.charCodeAt(0) - 48;
      digLen++;
      if (val > 255) return false;
    } else if (c === '.') {
      if (i === 0 || i === s.length - 1 || s[i - 1] === '.') return false;
      if (pos === 3) return false;
      pos++;
      val = 0;
      digLen = 0;
    } else {
      return false;
    }
  }
  return pos >= 3;
}

function parseIPv6(input: string): boolean {
  let s = input;
  const pct = s.indexOf('%');
  if (pct !== -1) {
    if (pct === s.length - 1) return false; // zone must be a non-empty string
    s = s.slice(0, pct);
  }
  let ellipsis = -1;
  if (s.length >= 2 && s[0] === ':' && s[1] === ':') {
    ellipsis = 0;
    s = s.slice(2);
    if (s.length === 0) return true;
  }
  let i = 0;
  while (i < 16) {
    let off = 0;
    let acc = 0;
    for (; off < s.length; off++) {
      const c = s[off]!;
      if (!ishex(c)) break;
      acc = acc * 16 + unhex(c);
      if (off > 3) return false; // more than 4 digits in group
      if (acc > 0xffff) return false;
    }
    if (off === 0) return false; // no digits
    if (off < s.length && s[off] === '.') {
      if (ellipsis < 0 && i !== 12) return false;
      if (i + 4 > 16) return false;
      if (!parseIPv4Fields(s)) return false;
      s = '';
      i += 4;
      break;
    }
    i += 2;
    s = s.slice(off);
    if (s.length === 0) break;
    if (s[0] !== ':') return false;
    if (s.length === 1) return false;
    s = s.slice(1);
    if (s[0] === ':') {
      if (ellipsis >= 0) return false; // multiple ::
      ellipsis = i;
      s = s.slice(1);
      if (s.length === 0) break;
    }
  }
  if (s.length !== 0) return false; // trailing garbage
  if (i < 16) return ellipsis >= 0;
  return ellipsis < 0; // the :: must expand to at least one field of zeros
}

// ---------------------------------------------------------------- the request URL

/** validEncoded: whether s is a valid escaped path (RFC 3986 pchar plus Go's leniencies). */
function validEncoded(s: string): boolean {
  const b = toBytes(s);
  for (let i = 0; i < b.length; i++) {
    if ("!$&'()*+,;=:@[]%".includes(b[i]!)) continue;
    if (shouldEscape(b.charCodeAt(i), Mode.Path)) return false;
  }
  return true;
}

/** s validated as an escaped part of the given mode (throws URLEscapeError), then re-escaped as Go's setPath/EscapedPath does. */
function reescape(s: string, mode: Mode): string {
  return escape(unescapeBytes(s, mode).toString('latin1'), mode);
}

/** The raw parts of a request URL as net/url parses them (http.NewRequest, a redirect's Location). */
export interface RequestURL {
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
export function escapedPath(u: RequestURL): string {
  return validEncoded(u.rawPath) ? u.rawPath : reescape(u.rawPath, Mode.Path);
}

/** url.URL.RequestURI: what the request line carries. */
export function requestURI(u: RequestURL): string {
  let r = escapedPath(u) || '/';
  if (u.forceQuery || u.rawQuery !== '') r += '?' + u.rawQuery;
  return r;
}

/** url.URL.String (enough of it for a Referer). */
export function urlString(u: RequestURL): string {
  let r = u.scheme ? u.scheme + ':' : '';
  if (u.authority || u.scheme) r += '//' + u.authority;
  const p = escapedPath(u);
  if (p !== '' && p[0] !== '/' && u.host !== '') r += '/';
  r += p;
  if (u.forceQuery || u.rawQuery !== '') r += '?' + u.rawQuery;
  if (u.rawFragment) r += '#' + reescape(u.rawFragment, Mode.Fragment);
  return r;
}

function splitAuthority(authority: string): { host: string; hostname: string; port: string } {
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

/** The query split off a URL's rest: forceQuery for a lone trailing '?'. */
function splitQuery(rest: string): { rest: string; forceQuery: boolean; rawQuery: string } {
  if (rest.endsWith('?') && rest.indexOf('?') === rest.length - 1) return { rest: rest.slice(0, -1), forceQuery: true, rawQuery: '' };
  const q = rest.indexOf('?');
  return q < 0 ? { rest, forceQuery: false, rawQuery: '' } : { rest: rest.slice(0, q), forceQuery: false, rawQuery: rest.slice(q + 1) };
}

function refuseControl(raw: string): void {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) throw new Error('net/url: invalid control character in URL');
  }
}

/**
 * url.Parse of an absolute request URL (http.NewRequest): a control byte is
 * refused, the fragment is cut off (a malformed escape in it refused), the
 * query kept as written, the path's escapes validated. Throws on what Go
 * refuses.
 */
export function parseRequestURL(raw: string): RequestURL {
  refuseControl(raw);
  const hash = raw.indexOf('#');
  const rest0 = hash >= 0 ? raw.slice(0, hash) : raw;
  const rawFragment = hash >= 0 ? raw.slice(hash + 1) : null;
  if (rawFragment) unescapeBytes(rawFragment, Mode.Fragment);
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest0);
  if (!m) throw new Error(`parse ${JSON.stringify(rest0)}: missing protocol scheme`);
  const { rest: afterQuery, forceQuery, rawQuery } = splitQuery(rest0.slice(m[0].length));
  let rest = afterQuery;
  let authority = '';
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2);
    authority = slash >= 0 ? rest.slice(2, slash) : rest.slice(2);
    rest = slash >= 0 ? rest.slice(slash) : '';
  }
  unescapeBytes(rest, Mode.Path);
  return { scheme: m[1]!.toLowerCase(), authority, ...splitAuthority(authority), rawPath: rest, forceQuery, rawQuery, rawFragment };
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
export function resolveReference(base: RequestURL, ref: string): RequestURL {
  refuseControl(ref);
  const hash = ref.indexOf('#');
  let rest = hash >= 0 ? ref.slice(0, hash) : ref;
  const rawFragment = hash >= 0 ? ref.slice(hash + 1) : null;
  if (rawFragment) unescapeBytes(rawFragment, Mode.Fragment);
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (rest.startsWith(':')) throw new Error('missing protocol scheme');
  const scheme = m ? m[1]!.toLowerCase() : '';
  if (m) rest = rest.slice(m[0].length);
  const q = splitQuery(rest);
  rest = q.rest;
  if (!rest.startsWith('/') && !scheme && (rest.split('/')[0] ?? '').includes(':')) throw new Error('first path segment in URL cannot contain colon');
  let authority: string | null = null;
  if (rest.startsWith('//') && (scheme !== '' || !rest.startsWith('///'))) {
    const slash = rest.indexOf('/', 2);
    authority = slash >= 0 ? rest.slice(2, slash) : rest.slice(2);
    rest = slash >= 0 ? rest.slice(slash) : '';
  }
  unescapeBytes(rest, Mode.Path);
  const refPath = validEncoded(rest) ? rest : reescape(rest, Mode.Path);
  if (scheme !== '' || (authority !== null && authority !== '')) {
    const a = authority ?? '';
    return { scheme: scheme || base.scheme, authority: a, ...splitAuthority(a), rawPath: resolvePath(refPath, ''), forceQuery: q.forceQuery, rawQuery: q.rawQuery, rawFragment };
  }
  let rawQuery = q.rawQuery;
  let forceQuery = q.forceQuery;
  let frag = rawFragment;
  if (rest === '' && !forceQuery && rawQuery === '') {
    rawQuery = base.rawQuery;
    forceQuery = false;
    if (!rawFragment) frag = base.rawFragment;
  }
  return { ...base, rawPath: resolvePath(escapedPath(base), refPath), forceQuery, rawQuery, rawFragment: frag };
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
