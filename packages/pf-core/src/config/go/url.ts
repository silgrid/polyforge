// url.ts — the part of Go 1.26's net/url.Parse that cellcfg.NormalizeServer
// and the driver's originKey read (polyforge#286 dev.29 B2; the path since
// CDEDUP, replacing D2d's copy): whether Parse errors, and u.Scheme, u.Host,
// u.Hostname(), u.Port(), the unescaped u.Path. Ported from net/url/url.go (parse,
// getScheme, parseAuthority, parseHost, unescape, validUserinfo,
// splitHostPort) and net/netip's ParseAddr; pinned by
// conformance/go/b2gocompat (test/config-go-compat.test.ts).
//
// Go works on bytes: the input is turned into a byte string (one char per
// UTF-8 byte, invalid bytes from text.ts's surrogate escape included), parsed
// with Go's byte logic, and the answers decoded back the same way, so a
// percent-escape that yields invalid UTF-8 in the host comes back escaped.
// The module's go.mod says go 1.26, so urlstrictcolons is on: an http or
// https host with more than one colon (outside brackets) is an error; other
// schemes split the port at the last colon. (A GODEBUG=urlstrictcolons=0
// override of the Go binary is not modelled.)

import { decodeGoString, encodeGoString } from './text.ts';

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
  const b = encodeGoString(raw).toString('latin1');
  const hash = b.indexOf('#');
  const u = hash < 0 ? b : b.slice(0, hash);
  const frag = hash < 0 ? '' : b.slice(hash + 1);
  const parsed = parse(u);
  if (parsed === null) return null;
  if (frag !== '' && unescape(frag, Mode.Fragment) === null) return null;
  const [hostname, port] = splitHostPort(parsed.host);
  return { scheme: fromBytes(parsed.scheme), host: fromBytes(parsed.host), hostname: fromBytes(hostname), port: fromBytes(port), path: fromBytes(parsed.path) };
}

function fromBytes(s: string): string {
  return decodeGoString(Buffer.from(s, 'latin1'));
}

const Mode = {
  Path: 1,
  Host: 2,
  Zone: 3,
  UserPassword: 4,
  Fragment: 5,
} as const;
type Mode = (typeof Mode)[keyof typeof Mode];

const isAlpha = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const ishex = (c: string | undefined): boolean => c !== undefined && (isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));
const unhex = (c: string): number => parseInt(c, 16);

/** shouldEscape for the host and zone modes (the only ones whose answer Parse consults). */
function hostShouldEscape(c: string): boolean {
  if (isAlpha(c) || isDigit(c)) return false;
  return !"!$&'()*+,;=:[]<>\"-_.~".includes(c);
}

/** Go's unescape: the unescaped byte string, or null on an EscapeError / InvalidHostError. */
function unescape(s: string, mode: Mode): string | null {
  let n = 0;
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === '%') {
      n++;
      if (i + 2 >= s.length || !ishex(s[i + 1]) || !ishex(s[i + 2])) return null;
      if (mode === Mode.Host && unhex(s[i + 1]!) < 8 && s.slice(i, i + 3) !== '%25') return null;
      if (mode === Mode.Zone) {
        const v = String.fromCharCode((unhex(s[i + 1]!) << 4) | unhex(s[i + 2]!));
        if (s.slice(i, i + 3) !== '%25' && v !== ' ' && hostShouldEscape(v)) return null;
      }
      i += 3;
    } else {
      if ((mode === Mode.Host || mode === Mode.Zone) && c.charCodeAt(0) < 0x80 && hostShouldEscape(c)) return null;
      i++;
    }
  }
  if (n === 0) return s; // '+' stays '+' outside query components
  let t = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%') {
      t += String.fromCharCode((unhex(s[i + 1]!) << 4) | unhex(s[i + 2]!));
      i += 2;
    } else {
      t += s[i];
    }
  }
  return t;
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
  const path = unescape(rest, Mode.Path); // setPath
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
    if (unescape(userinfo, Mode.UserPassword) === null) return null;
  } else if (unescape(userinfo.slice(0, colon), Mode.UserPassword) === null || unescape(userinfo.slice(colon + 1), Mode.UserPassword) === null) {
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
    const unescapedColonPort = unescape(colonPort, Mode.Host);
    if (unescapedColonPort === null) return null;
    const hostname = host.slice(1, close);
    let unescapedHostname: string;
    const zoneIdx = hostname.indexOf('%25');
    if (zoneIdx >= 0) {
      const hostPart = unescape(hostname.slice(0, zoneIdx), Mode.Host);
      if (hostPart === null) return null;
      const zonePart = unescape(hostname.slice(zoneIdx), Mode.Zone);
      if (zonePart === null) return null;
      unescapedHostname = hostPart + zonePart;
    } else {
      const h = unescape(hostname, Mode.Host);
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
  return unescape(host, Mode.Host);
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
