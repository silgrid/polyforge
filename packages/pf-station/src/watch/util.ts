// util.ts — the small Go readings the watch face's files share (polyforge#286 dev.29 E3): net/url's query parse,
// strconv.ParseInt, the signal-0 liveness probe and the live-dispatch gate (Go watchsnap.go pidAlive,
// stepDispatchLive; query.go holdsWI).

import { join, posix } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { queryUnescape } from '@polyforge/pf-core/aihub';
import type { runtime } from '@polyforge/pf-engine/seams';
import { StateRunning } from '@polyforge/pf-engine/runtime/state';
import type { WatchCell, WatchFns } from './deps.ts';

/**
 * Go r.URL.Query(): url.ParseQuery of the raw query with its errors dropped — a piece holding ';' or a malformed
 * escape is skipped, an empty piece too; '+' is a space.
 */
export function queryValues(rawQuery: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const piece of rawQuery.split('&')) {
    if (piece.includes(';') || piece === '') continue;
    const eq = piece.indexOf('=');
    let k: string;
    let v: string;
    try {
      k = queryUnescape(eq < 0 ? piece : piece.slice(0, eq)).toString('utf8');
      v = queryUnescape(eq < 0 ? '' : piece.slice(eq + 1)).toString('utf8');
    } catch {
      continue;
    }
    const vs = m.get(k);
    if (vs) vs.push(v);
    else m.set(k, [v]);
  }
  return m;
}

/** Go url.Values.Get: the key's first value, "" when absent. */
export function queryGet(q: Map<string, string[]>, key: string): string {
  return q.get(key)?.[0] ?? '';
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

/** Go strconv.ParseInt(s, 10, 64): a sign, then decimal digits only; null for a syntax or range error. */
export function parseInt64(s: string): bigint | null {
  if (!/^[+-]?[0-9]+$/.test(s)) return null;
  const n = BigInt(s);
  return n < INT64_MIN || n > INT64_MAX ? null : n;
}

/** A bigint the wire carries: a number while it is safe, else the bigint itself (gojson encodes either exactly). */
export function wireInt(n: bigint): number {
  return (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n) as number;
}

/** Go filepath.Clean on Unix: the lexical normal form, no trailing slash ("" → "."). */
export function goClean(p: string): string {
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** Go m[key] on a decoded map (a plain object): its own entry only, never an Object.prototype member. */
export function own<V>(m: Record<string, V> | null | undefined, key: string): V | undefined {
  return m && Object.hasOwn(m, key) ? m[key] : undefined;
}

/** Go pidAlive: whether pid names a live process (signal 0; EPERM = it exists under another uid). */
export function pidAlive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Go stepDispatchLive: the job runs with a live driver and its execution record's current step is in_progress (a
 * job with no execution record yet has no running step).
 */
export async function stepDispatchLive(ji: runtime.JobInfo, fns: Pick<WatchFns, 'readExecutionFile'>): Promise<boolean> {
  if (ji.state !== StateRunning || ji.agent === null) return false;
  const ex = await fns.readExecutionFile(join(ji.capsuleDir, capsule.ExecutionJSON));
  if (ex === null) return false;
  const st = own(ex.steps, ex.current_step ?? '');
  return st !== null && st !== undefined && st.status === capsule.StepInProgress;
}

/**
 * Go holdsWI: THIS Cell holds the work item — a local queue entry or a local job. An aihub record alone never
 * counts (it would make the holder-side "not held here" refusal unreachable).
 */
export function holdsWI(cell: Pick<WatchCell, 'queue' | 'rt'>, wi: string): boolean {
  return cell.queue.isPending(wi) || cell.rt.info(wi) !== null;
}
