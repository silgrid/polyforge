// frozengo.ts — the frozen answers of a retired Go cross-check tool (polyforge#286 dev.29 GS). The Go pf and the
// conformance/go tools that linked it are gone; what each tool answered while it still ran is a table under
// conformance/tables, one entry per call the tests made: the request, the files the call could see, the answer and
// the files it left. A test's runGo keeps its shape and asks the table instead of a process:
//
//   - the request must be the one recorded and the temp dirs it names must hold exactly the files recorded (path,
//     kind, mode, sha256 of the bytes) — the frozen answer is the answer to that input and no other, so an input
//     that drifts fails the test instead of comparing against an answer to something else;
//   - the files the Go call wrote (or removed) are laid back into those dirs, then its answer is returned.
//
// The temp dirs differ from run to run: every path under the OS temp dir is recorded as ⟦T<n>⟧ (its top-level dir
// under the temp dir, numbered in the order the request names them), in the request, in the answer and inside the
// files, and the repository root as ⟦REPO⟧. Strings and file bodies over 64 KiB are stored gzip+base64.
//
// A table may narrow what a call is taken to see (Options.scope: the entries the tool reads) and name the values a
// live writer mints afresh each run (Options.volatile: session secrets, clock stamps). Each distinct volatile value
// found in the request and the in-scope files is recorded as ⟦V<n>⟧ in order of appearance, so the answer the tool
// gave for a value is the answer for the value this run minted in its place.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** A recorded file-system entry the Go call left: a file (text or gzip+base64 bytes), a dir, a symlink. */
type Written = { mode: string; text?: string; gz?: string; dir?: true; link?: string };

interface Call {
  request: unknown;
  /** Every entry under the request's temp dirs before the call: `<mode>:<sha256>`, `d<mode>` or `l:<target>`. */
  reads: Record<string, string>;
  answer: unknown;
  /** The entries the call created or changed (null: removed). */
  writes: Record<string, Written | null>;
}

interface Table {
  source: string;
  frozen_from: string;
  method: string;
  calls: Call[];
}

const GZ = '⟦gz⟧';

function gunzip(b64: string): Buffer {
  return gunzipSync(Buffer.from(b64, 'base64'));
}

/** The table's stored form back to plain JSON values: {"⟦gz⟧": …} objects are the strings they hold. */
function expand(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(expand);
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === GZ) return gunzip(o[GZ] as string).toString('utf8');
    return Object.fromEntries(keys.map((k) => [k, expand(o[k])]));
  }
  return v;
}

/** The temp dirs (top level under the OS temp dir) a request names, in order of first mention. */
function tempRoots(req: unknown): string[] {
  const tmp = os.tmpdir().replace(/\/+$/, '') + '/';
  const roots: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(new RegExp(escapeRe(tmp) + '[^/\\s"\'\\x00]+', 'g'))) if (!roots.includes(m[0])) roots.push(m[0]);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit(req);
  return roots;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The real paths ↔ placeholders of one call: the temp roots (longest first, so no root eats another's prefix) and the repository. */
function placeholders(roots: string[]): [string, string][] {
  const pairs: [string, string][] = roots.map((r, i) => [r, `⟦T${i}⟧`]);
  pairs.push([repoRoot.replace(/\/+$/, ''), '⟦REPO⟧']);
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

function swapString(s: string, pairs: [string, string][], back: boolean): string {
  for (const [real, ph] of pairs) s = back ? s.split(ph).join(real) : s.split(real).join(ph);
  return s;
}

function swap(v: unknown, pairs: [string, string][], back: boolean): unknown {
  if (typeof v === 'string') return swapString(v, pairs, back);
  if (Array.isArray(v)) return v.map((x) => swap(x, pairs, back));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [swapString(k, pairs, back), swap(x, pairs, back)]));
  }
  return v;
}

function swapBytes(b: Buffer, pairs: [string, string][], back: boolean): Buffer {
  for (const [real, ph] of pairs) {
    const from = Buffer.from(back ? ph : real);
    const to = Buffer.from(back ? real : ph);
    if (b.indexOf(from) < 0) continue;
    const parts: Buffer[] = [];
    let at = 0;
    for (let i = b.indexOf(from); i >= 0; i = b.indexOf(from, at)) {
      parts.push(b.subarray(at, i), to);
      at = i + from.length;
    }
    parts.push(b.subarray(at));
    b = Buffer.concat(parts);
  }
  return b;
}

const modeOf = (st: fs.Stats): string => (st.mode & 0o7777).toString(8).padStart(4, '0');

/** What a table takes a call to see. */
export interface Options {
  /** The placeholder paths (⟦T0⟧/…) of the entries the tool reads; default every entry under the temp roots. */
  scope?: RegExp;
  /** The values a live writer mints afresh each run. */
  volatile?: RegExp[];
}

/** The in-scope entries under the call's temp roots: [real path, stat], in path order. */
function entries(roots: string[], pairs: [string, string][], scope: RegExp | undefined): [string, fs.Stats][] {
  const out: [string, fs.Stats][] = [];
  const visit = (p: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (!scope || scope.test(swapString(p, pairs, false))) out.push([p, st]);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const name of fs.readdirSync(p).sort()) visit(path.join(p, name));
  };
  for (const r of roots) visit(r);
  return out;
}

/** Every in-scope entry, keyed by its placeholder path. */
function snapshot(found: [string, fs.Stats][], pairs: [string, string][]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [p, st] of found) {
    const key = swapString(p, pairs, false);
    if (st.isSymbolicLink()) out.set(key, 'l:' + swapString(fs.readlinkSync(p), pairs, false));
    else if (st.isDirectory()) out.set(key, 'd' + modeOf(st));
    else if (st.isFile()) out.set(key, modeOf(st) + ':' + createHash('sha256').update(swapBytes(fs.readFileSync(p), pairs, false)).digest('hex'));
    else out.set(key, 'x' + modeOf(st));
  }
  return out;
}

/** One call's frame: the placeholders, the request as recorded and what the call sees. */
function frame(req: unknown, opts: Options): { pairs: [string, string][]; request: unknown; reads: Map<string, string> } {
  const roots = tempRoots(req);
  let pairs = placeholders(roots);
  const found = entries(roots, pairs, opts.scope);
  if (opts.volatile?.length) {
    const texts = [JSON.stringify(req), ...found.filter(([, st]) => st.isFile()).map(([p]) => fs.readFileSync(p).toString('latin1'))];
    const seen: string[] = [];
    for (const re of opts.volatile) {
      for (const t of texts) for (const m of t.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))) if (!seen.includes(m[0])) seen.push(m[0]);
    }
    pairs = [...pairs, ...seen.map((v, i): [string, string] => [v, `⟦V${i}⟧`])].sort((a, b) => b[0].length - a[0].length);
  }
  return { pairs, request: swap(JSON.parse(JSON.stringify(req)), pairs, false), reads: snapshot(found, pairs) };
}

function keyOf(request: unknown, reads: Record<string, string> | Map<string, string>): string {
  const sorted = [...(reads instanceof Map ? reads.entries() : Object.entries(reads))].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(request)).update('\n').update(JSON.stringify(sorted)).digest('hex');
}

/** Lays a call's writes back under the current temp roots. */
function lay(writes: Record<string, Written | null>, pairs: [string, string][]): void {
  const entries = Object.entries(writes).map(([k, w]) => [swapString(k, pairs, true), w] as const);
  // removals deepest first; then dirs shallowest first, files, links; then modes deepest first (a read-only dir last)
  for (const [p, w] of [...entries].sort((a, b) => b[0].length - a[0].length)) if (w === null) fs.rmSync(p, { recursive: true, force: true });
  const live = entries.filter((e): e is readonly [string, Written] => e[1] !== null).sort((a, b) => a[0].length - b[0].length);
  for (const [p, w] of live) {
    if (w.dir) fs.mkdirSync(p, { recursive: true });
    else if (w.link !== undefined) {
      fs.rmSync(p, { force: true });
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.symlinkSync(swapString(w.link, pairs, true), p);
    } else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      try {
        fs.chmodSync(p, 0o600);
      } catch {
        // a new file
      }
      const raw = w.gz !== undefined ? gunzip(w.gz) : Buffer.from(w.text ?? '', 'utf8');
      fs.writeFileSync(p, swapBytes(raw, pairs, true));
    }
  }
  for (const [p, w] of [...live].reverse()) if (w.link === undefined) fs.chmodSync(p, parseInt(w.mode, 8));
}

const loaded = new Map<string, { table: Table; byKey: Map<string, Call> }>();

function load(name: string): { table: Table; byKey: Map<string, Call> } {
  const had = loaded.get(name);
  if (had) return had;
  const table = JSON.parse(fs.readFileSync(path.join(repoRoot, 'conformance', 'tables', name), 'utf8')) as Table;
  const byKey = new Map<string, Call>();
  for (const c of table.calls) byKey.set(keyOf(expand(c.request), c.reads), c);
  const t = { table, byKey };
  loaded.set(name, t);
  return t;
}

/**
 * The frozen Go tool of table `name` (a file under conformance/tables): a function from a request to the answer
 * the tool gave for it, laying the files the tool wrote. A request (or a temp-dir state) the table does not hold
 * throws.
 */
export function frozenGo(name: string, opts: Options = {}): (req: unknown) => any {
  return (req: unknown) => {
    const { table, byKey } = load(name);
    const { pairs, request, reads } = frame(req, opts);
    const call = byKey.get(keyOf(request, reads));
    if (!call) {
      const text = JSON.stringify(request);
      const same = table.calls.filter((c) => JSON.stringify(expand(c.request)) === text);
      let why = 'no recorded call has this request';
      if (same.length > 0) {
        const want = same[0]!.reads;
        const diff = [...new Set([...Object.keys(want), ...reads.keys()])].filter((k) => want[k] !== reads.get(k)).sort();
        why = `the request is recorded, but the temp dirs differ at ${diff.slice(0, 8).join(', ')}${diff.length > 8 ? ` (+${diff.length - 8})` : ''}`;
      }
      throw new Error(`${name} (frozen from ${table.source} at ${table.frozen_from}): ${why}; request ${text.slice(0, 400)}`);
    }
    lay(call.writes, pairs);
    return swap(expand(call.answer), pairs, true);
  };
}
