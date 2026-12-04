// shared.ts — the small Go pieces the execution-plane verbs use from files
// other lanes port (polyforge#286 dev.29 C5): api.DisplayName, the lenient
// json.Unmarshal the verbs ignore errors of, verbs_aihub.go readValueOrStdin,
// render.go waitingText/waitingSplit, verbs_workflow.go laneOf (with
// config_workflows.go readDaemonFacts), the Go time/fmt formatting the
// renderers need. Private to this directory until the owning lanes land
// their exports (C1 file, C2 queue, C7 workflows); then merge.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { api, decode, type GoType } from '@polyforge/pf-core/contract';
import { GoPathError, LaneSet, type Lane } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import type { RawJSON } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';

/** api.DisplayName: the slug, else the id. */
export function displayName(slug: string | null | undefined, id: string): string {
  return slug ? slug : id;
}

/** The text of a raw body (empty for none). */
export function text(raw: Uint8Array | null | undefined): string {
  return raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '';
}

/**
 * `_ = json.Unmarshal(raw, &v)` for a struct: the decoded value, or the
 * zero struct ({}) when the body does not decode (Go's partial fill on a
 * type mismatch is not reproduced: a mismatched body reads as empty).
 */
export function decodeLoose<T>(t: GoType<T>, raw: Uint8Array | null | undefined): Partial<T> {
  try {
    const v = decode(t, text(raw));
    return (v ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}

/** A top-level JSON object of raw (null when raw is not one): the `_ = json.Unmarshal(raw, &struct{...})` reads of single fields. */
export function objectOf(raw: Uint8Array | null | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text(raw));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A string field of a JSON object ("" when absent or not a string). */
export function stringField(o: Record<string, unknown> | null, key: string): string {
  const v = o?.[key];
  return typeof v === 'string' ? v : '';
}

/** Go closeName: the display name a pause/wrap answer carries (its slug), else the operator's spelling. */
export function closeName(raw: RawJSON, arg: string): string {
  return displayName(stringField(objectOf(raw), 'slug'), arg);
}

/** Go readValueOrStdin: "-" reads all stdin, "@path" reads a file, anything else is the value itself. */
export function readValueOrStdin(cli: Pick<CliContext, 'stdin' | 'cwd'>, v: string): string {
  if (v === '-') return cli.stdin.readAll().toString('utf8');
  if (v.startsWith('@')) {
    const path = v.slice(1);
    // Go's *PathError: "<op> <path>: <strerror>" (os.ReadFile("") fails to open; a directory opens, then fails to read)
    if (path === '') throw new GoPathError('open', path, 'ENOENT');
    try {
      return readFileSync(resolve(cli.cwd, path), 'utf8');
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (typeof err?.code !== 'string') throw e;
      throw new GoPathError(err.syscall === 'read' ? 'read' : 'open', path, err.code, err.errno);
    }
  }
  return v;
}

/** render.go waitingText: "polyforge#3 (running), polyforge#5 (child, failed), …". */
export function waitingText(list: readonly api.WaitingBlocker[]): string {
  return list.map((b) => (b.via === 'child' ? `${b.slug ?? ''} (child, ${b.status ?? ''})` : `${b.slug ?? ''} (${b.status ?? ''})`)).join(', ');
}

/** render.go waitingSplit: the slugs of the `blocks` blockers and of the children, each in list order. */
export function waitingSplit(list: readonly api.WaitingBlocker[]): { edges: string[]; children: string[] } {
  const edges: string[] = [];
  const children: string[] = [];
  for (const b of list) (b.via === 'child' ? children : edges).push(b.slug ?? '');
  return { edges, children };
}

/** config_workflows.go readDaemonFacts: one read of the Host's status (no Cell header), unreachable on any failure. */
async function readDaemonFacts(cli: CliContext): Promise<{ reachable: boolean; workflowsDir: string }> {
  let raw: RawJSON;
  try {
    raw = await callEngine(cli.engineFor('', cli.hostSocket()), 'GET', '/status');
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  return { reachable: true, workflowsDir: stringField(objectOf(raw), 'workflows_dir') };
}

/**
 * verbs_workflow.go laneOf: the lane a project's work item bound to bundle
 * runs on — its workspace's lane set (the routed Cell's mapping) over the
 * station's workflows dir. null when the mapping cannot be read, the
 * station does not answer or names no workflows dir, or the lane is not in
 * the set or does not load; callers read null as a lane requiring
 * acceptance.
 */
export async function laneOf(cli: CliContext, project: string, bundle: string): Promise<Lane | null> {
  let plan;
  try {
    ({ plan } = await cli.routedCellMapping());
  } catch {
    return null;
  }
  const facts = await readDaemonFacts(cli);
  if (!facts.reachable || facts.workflowsDir === '') return null;
  let ws = '';
  try {
    ws = plan.workspaceFor(project);
  } catch {
    ws = '';
  }
  try {
    const r = LaneSet.forWorkspace(facts.workflowsDir, ws).load(bundle);
    return r.error ? null : r.lane;
  } catch {
    return null;
  }
}

const ZERO_TIME_MS = Date.parse('0001-01-01T00:00:00Z');

/** A time.Time as written on the wire ("" or absent = the zero time), in epoch milliseconds. */
export function timeMs(v: string | Date | null | undefined): number {
  if (v === undefined || v === null || v === '') return ZERO_TIME_MS;
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

/** time.Time.IsZero of a wire time. */
export function isZeroTime(v: string | Date | null | undefined): boolean {
  return timeMs(v) === ZERO_TIME_MS;
}

/** time.Time.Format(time.RFC3339) of a wire time: the seconds, no fraction, "Z" for a zero offset (else ±hh:mm as written). */
export function formatRFC3339(v: string | Date | null | undefined): string {
  if (v === undefined || v === null || v === '') return '0001-01-01T00:00:00Z';
  const s = v instanceof Date ? v.toISOString() : v;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (!m) return s;
  const zone = m[2] === 'Z' || m[2] === '+00:00' || m[2] === '-00:00' ? 'Z' : m[2]!;
  return m[1]! + zone;
}

/** fmt's %.1f (strconv 'f', 1): correctly rounded, an exact tie to even (JS toFixed rounds a tie up). */
export function fixed1(x: number): string {
  const q = x * 4;
  if (Number.isFinite(x) && Number.isInteger(q) && Math.abs(q) % 2 === 1) {
    // x = odd/4: x*10 is exactly k.5 — round half to even
    const k = Math.trunc(x * 10);
    const even = Math.abs(k) % 2 === 0 ? k : k + Math.sign(x);
    return (even / 10).toFixed(1);
  }
  return x.toFixed(1);
}

/** fmt's %-<width>s: s padded with spaces to width runes. */
export function padRunes(s: string, width: number): string {
  const n = [...s].length;
  return n >= width ? s : s + ' '.repeat(width - n);
}

/** fmt's %v of an interface value from JSON (string, number, bool, nil); a number in Go's %v (strconv 'g' shortest). */
export function goV(v: unknown): string {
  if (v === undefined || v === null) return '<nil>';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    // %v of a float64 is %g with the shortest precision: an exponent below -4 or at 21 and above
    const exp = v === 0 ? 0 : Math.floor(Math.log10(Math.abs(v)));
    if (v !== 0 && (exp < -4 || exp >= 21)) {
      const [mant, e] = v.toExponential().split('e') as [string, string];
      const n = Number(e);
      return `${mant}e${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(2, '0')}`;
    }
    return String(v);
  }
  return JSON.stringify(v);
}

/** sort.Strings: byte-wise (UTF-8) order. */
export function sortStrings(list: readonly string[]): string[] {
  return [...list].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
}
