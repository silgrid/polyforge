// match.ts — Go 1.22 ServeMux pattern matching, as far as the station's table needs it (polyforge#286 dev.29 E0;
// Go net/http routing_tree.go/pattern.go): a request target is split at "?", its escaped path split at "/" and each
// segment unescaped; a literal segment matches itself, {name} one non-empty segment, {name...} the rest. A GET row
// also matches HEAD, a row without a method every method; among the rows that match, the most specific wins
// (literal over wildcard over rest, segment by segment). Path cleaning and its 301 are not ported: the CLI never
// sends an unclean path, and one simply matches no row.

/** A request target taken apart. */
export interface Target {
  /** the escaped path, no query (Go r.URL.EscapedPath()) */
  escaped: string;
  /** after "?" (Go r.URL.RawQuery) */
  rawQuery: string;
  /** the unescaped path (Go r.URL.Path) */
  decoded: string;
  /** the escaped path's segments, each unescaped */
  segments: string[];
}

/** Percent-unescapes s (Go url.PathUnescape: "+" stays "+"); null for a malformed escape. */
export function unescape(s: string): string | null {
  if (!s.includes('%')) return s;
  const bytes: number[] = [];
  for (let i = 0; i < s.length; ) {
    const c = s.charCodeAt(i);
    if (c === 0x25) {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 3;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    i += ch.length;
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The target of a request line (origin form); null when Go's server would answer 400 (no leading "/", a bad escape). */
export function parseTarget(target: string): Target | null {
  const q = target.indexOf('?');
  const escaped = q < 0 ? target : target.slice(0, q);
  const rawQuery = q < 0 ? '' : target.slice(q + 1);
  if (!escaped.startsWith('/')) return null;
  const decoded = unescape(escaped);
  if (decoded === null) return null;
  const segments: string[] = [];
  for (const raw of escaped.slice(1).split('/')) {
    const seg = unescape(raw);
    if (seg === null) return null;
    segments.push(seg);
  }
  return { escaped, rawQuery, decoded, segments };
}

type Seg = { kind: 'lit'; text: string } | { kind: 'wild'; name: string } | { kind: 'rest'; name: string };

/** A compiled row. */
export interface Pattern<R> {
  row: R;
  method: string;
  segs: Seg[];
}

export function compile<R>(row: R, method: string, path: string): Pattern<R> {
  const segs: Seg[] = path
    .slice(1)
    .split('/')
    .map((s): Seg => {
      const m = /^\{([A-Za-z_][A-Za-z0-9_]*)(\.\.\.)?\}$/.exec(s);
      if (m === null) return { kind: 'lit', text: s };
      return m[2] ? { kind: 'rest', name: m[1]! } : { kind: 'wild', name: m[1]! };
    });
  return { row, method, segs };
}

function matchPath(p: Pattern<unknown>, segments: readonly string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < p.segs.length; i++) {
    const s = p.segs[i]!;
    if (s.kind === 'rest') {
      if (segments.length <= i) return null;
      params[s.name] = segments.slice(i).join('/');
      return params;
    }
    if (i >= segments.length) return null;
    const got = segments[i]!;
    if (s.kind === 'lit') {
      if (got !== s.text) return null;
    } else {
      if (got === '') return null;
      params[s.name] = got;
    }
  }
  return segments.length === p.segs.length ? params : null;
}

const RANK = { lit: 2, wild: 1, rest: 0 } as const;

/** >0 when a is more specific than b. */
function specificity(a: Pattern<unknown>, b: Pattern<unknown>): number {
  for (let i = 0; i < Math.min(a.segs.length, b.segs.length); i++) {
    const d = RANK[a.segs[i]!.kind] - RANK[b.segs[i]!.kind];
    if (d !== 0) return d;
  }
  if (a.segs.length !== b.segs.length) return a.segs.length - b.segs.length;
  return (a.method === '' ? 0 : 1) - (b.method === '' ? 0 : 1);
}

function methodMatches(pattern: string, method: string): boolean {
  return pattern === '' || pattern === method || (pattern === 'GET' && method === 'HEAD');
}

/** The match of one table: the row and its params, else the methods the path is served for (Go's Allow; empty = 404). */
export function match<R>(table: readonly Pattern<R>[], method: string, segments: readonly string[]): { row: R; params: Record<string, string> } | { row: null; allow: string[] } {
  let best: { p: Pattern<R>; params: Record<string, string> } | null = null;
  const allow = new Set<string>();
  for (const p of table) {
    const params = matchPath(p, segments);
    if (params === null) continue;
    if (!methodMatches(p.method, method)) {
      allow.add(p.method);
      if (p.method === 'GET') allow.add('HEAD');
      continue;
    }
    if (best === null || specificity(p, best.p) > 0) best = { p, params };
  }
  if (best !== null) return { row: best.p.row, params: best.params };
  return { row: null, allow: [...allow].sort() };
}
