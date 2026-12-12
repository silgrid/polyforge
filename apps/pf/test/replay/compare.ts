// compare.ts — how a replayed run's output is judged against the recording (polyforge#286 dev.29 CR,
// plan-test §2.1): exit exactly; stdout and stderr cut into JSON documents and text lines — a JSON document
// compares semantically (key order, spacing and Go's < escapes do not matter; values, types, null and
// array order do), a text line verbatim after normalization. A stderr envelope ({code, detail, extra}) is a
// JSON document: code and extra exactly, detail verbatim (it is normalized before the comparison).

/** A piece of a run's output: a JSON document (one or more whole lines) or one text line. */
export type Segment = { kind: 'json'; value: unknown; line: number } | { kind: 'text'; text: string; line: number };

/** Cuts output into segments. A line opening with { or [ starts a JSON document when it and the lines after it parse as one. */
export function segment(s: string): Segment[] {
  const out: Segment[] = [];
  const lines = s.split('\n');
  // fast path: the whole output is one document (the common --json shape, possibly pretty-printed)
  const lead = s.trimStart()[0];
  if (lead === '{' || lead === '[') {
    const whole = tryParse(s);
    if (whole.ok) {
      out.push({ kind: 'json', value: whole.value, line: 1 });
      if (s.endsWith('\n')) out.push({ kind: 'text', text: '', line: lines.length });
      return out;
    }
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const head = line.trimStart()[0];
    if (head === '{' || head === '[') {
      let end = -1;
      let value: unknown;
      for (let j = i; j < lines.length; j++) {
        const r = tryParse(lines.slice(i, j + 1).join('\n'));
        if (r.ok) {
          end = j;
          value = r.value;
          break;
        }
      }
      if (end >= 0) {
        out.push({ kind: 'json', value, line: i + 1 });
        i = end + 1;
        continue;
      }
    }
    out.push({ kind: 'text', text: line, line: i + 1 });
    i++;
  }
  return out;
}

function tryParse(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) as unknown };
  } catch {
    return { ok: false };
  }
}

function kindOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s.length > 160 ? s.slice(0, 157) + '...' : s;
}

/** Two differing strings, shown around their first difference. */
export function showStringDiff(want: string, got: string): string {
  let i = 0;
  while (i < want.length && i < got.length && want[i] === got[i]) i++;
  const from = Math.max(0, i - 40);
  const cut = (s: string) => (from > 0 ? '…' : '') + JSON.stringify(s.slice(from, i + 80)).slice(1, -1) + (s.length > i + 80 ? '…' : '');
  return `first difference at offset ${i}: want "${cut(want)}", got "${cut(got)}"`;
}

/** The first difference between two JSON values (null = equal). */
export function jsonDiff(want: unknown, got: unknown, at = '$'): string | null {
  const kw = kindOf(want);
  const kg = kindOf(got);
  if (kw !== kg) return `${at}: want ${kw} ${show(want)}, got ${kg} ${show(got)}`;
  if (kw === 'array') {
    const w = want as unknown[];
    const g = got as unknown[];
    if (w.length !== g.length) return `${at}: want ${w.length} elements, got ${g.length}`;
    for (let i = 0; i < w.length; i++) {
      const d = jsonDiff(w[i], g[i], `${at}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (kw === 'object') {
    const w = want as Record<string, unknown>;
    const g = got as Record<string, unknown>;
    for (const k of Object.keys(w)) {
      if (!Object.hasOwn(g, k)) return `${at}.${k}: missing (want ${show(w[k])})`;
    }
    for (const k of Object.keys(g)) {
      if (!Object.hasOwn(w, k)) return `${at}.${k}: unexpected (got ${show(g[k])})`;
    }
    for (const k of Object.keys(w)) {
      const d = jsonDiff(w[k], g[k], `${at}.${k}`);
      if (d) return d;
    }
    return null;
  }
  if (Object.is(want, got) || want === got) return null;
  if (typeof want === 'string' && typeof got === 'string') return `${at}: ${showStringDiff(want, got)}`;
  return `${at}: want ${show(want)}, got ${show(got)}`;
}

function isEnvelope(v: unknown): v is { code: unknown; detail?: unknown; extra?: unknown } {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && 'code' in v;
}

/** Compares a stream (stdout or stderr) of a run; null = equal, else the first difference. */
export function compareStream(name: string, want: string, got: string): string | null {
  if (want === got) return null;
  const ws = segment(want);
  const gs = segment(got);
  const n = Math.max(ws.length, gs.length);
  for (let i = 0; i < n; i++) {
    const w = ws[i];
    const g = gs[i];
    if (w === undefined) return `${name}: unexpected extra output at line ${g?.line}: ${show(g?.kind === 'json' ? g.value : g?.text)}`;
    if (g === undefined) return `${name}: output ends early; want at line ${w.line}: ${show(w.kind === 'json' ? w.value : w.text)}`;
    if (w.kind === 'json' && g.kind === 'json') {
      if (isEnvelope(w.value) && isEnvelope(g.value)) {
        if (w.value.code !== g.value.code) return `${name}: envelope code: want ${show(w.value.code)}, got ${show(g.value.code)}`;
        const de = jsonDiff(w.value.extra ?? null, g.value.extra ?? null, 'extra');
        if (de) return `${name}: envelope ${de}`;
        if (w.value.detail !== g.value.detail) {
          const both = typeof w.value.detail === 'string' && typeof g.value.detail === 'string';
          return `${name}: envelope detail: ${both ? showStringDiff(w.value.detail as string, g.value.detail as string) : `want ${show(w.value.detail)}, got ${show(g.value.detail)}`}`;
        }
      }
      const d = jsonDiff(w.value, g.value, '$');
      if (d) return `${name} (JSON at line ${w.line}): ${d}`;
      continue;
    }
    if (w.kind === 'text' && g.kind === 'text') {
      if (w.text !== g.text) return `${name} line ${w.line}: ${w.text.length > 120 || g.text.length > 120 ? showStringDiff(w.text, g.text) : `want ${show(w.text)}, got ${show(g.text)}`}`;
      continue;
    }
    return `${name} line ${w.line}: want ${w.kind === 'json' ? 'a JSON document ' + show(w.value) : 'text ' + show(w.kind === 'text' ? w.text : '')}, got ${g.kind === 'json' ? 'a JSON document ' + show(g.value) : 'text ' + show(g.kind === 'text' ? g.text : '')}`;
  }
  return null;
}

/** Compares a request body: JSON semantically when both sides are JSON, else verbatim. */
export function sameBody(want: string, got: string): boolean {
  if (want === got) return true;
  const w = tryParse(want);
  const g = tryParse(got);
  return w.ok && g.ok && jsonDiff(w.value, g.value) === null;
}

/** Compares a request target: the path verbatim, the query as a multiset of decoded key=value pairs. */
export function samePath(want: string, got: string): boolean {
  if (want === got) return true;
  const [wp, wq = ''] = splitOnce(want, '?');
  const [gp, gq = ''] = splitOnce(got, '?');
  if (decodePath(wp) !== decodePath(gp)) return false;
  return queryKey(wq) === queryKey(gq);
}

function splitOnce(s: string, sep: string): [string, string | undefined] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)];
}

function decodePath(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

function queryKey(q: string): string {
  const pairs: string[] = [];
  for (const [k, v] of new URLSearchParams(q)) pairs.push(JSON.stringify([k, v]));
  return pairs.sort().join('&');
}
