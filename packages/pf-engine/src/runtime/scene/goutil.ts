// goutil.ts — the small Go-library behaviours the scene port needs beyond pf-core gostd (polyforge#286 dev.29 D1f):
// os.RemoveAll, filepath.Walk, strings.Cut and the UnixNano-in-base-36 suffix the quarantine and the adopt store name
// their siblings with. Internal to this module (index.ts does not export it).

import * as fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { compareGo, pathError } from '@polyforge/pf-core/gostd';

/** Go's %v of an error (the message), or String(x) of anything else thrown. */
export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** os.RemoveAll: nil for a missing path. */
export async function removeAll(p: string): Promise<void> {
  try {
    await fsp.rm(p, { recursive: true, force: true });
  } catch (e) {
    throw pathError('unlinkat', p, e);
  }
}

/** strings.Cut. */
export function cut(s: string, sep: string): [before: string, after: string, found: boolean] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, '', false] : [s.slice(0, i), s.slice(i + sep.length), true];
}

let lastNano = 0n;

/** strconv.FormatInt(time.Now().UnixNano(), 36), strictly increasing within this process. */
export function nanoStamp36(): string {
  let n = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  if (n <= lastNano) n = lastNano + 1n;
  lastNano = n;
  return n.toString(36);
}

/** filepath.SkipDir. */
export const SkipDir = Symbol('SkipDir');

/** One filepath.Walk visit: info is null when err is not (the lstat failed). */
export type WalkFunc = (p: string, info: Stats | null, err: Error | null) => Promise<void | typeof SkipDir>;

/**
 * filepath.Walk: root first, then each directory's entries in name order (os.Lstat, never following a link); a
 * directory whose read fails is visited a second time with the error. A thrown error ends the walk.
 */
export async function walk(root: string, fn: WalkFunc): Promise<void> {
  let info: Stats;
  try {
    info = await fsp.lstat(root);
  } catch (e) {
    await fn(root, null, pathError('lstat', root, e));
    return;
  }
  await walkIn(root, info, fn);
}

async function walkIn(p: string, info: Stats, fn: WalkFunc): Promise<void> {
  if (!info.isDirectory()) {
    await fn(p, info, null);
    return;
  }
  if ((await fn(p, info, null)) === SkipDir) return;
  let names: string[];
  try {
    names = (await fsp.readdir(p)).sort(compareGo);
  } catch (e) {
    await fn(p, info, pathError('open', p, e));
    return;
  }
  for (const name of names) {
    const child = path.join(p, name);
    let ci: Stats;
    try {
      ci = await fsp.lstat(child);
    } catch (e) {
      if ((await fn(child, null, pathError('lstat', child, e))) === SkipDir) continue;
      continue;
    }
    if (ci.isDirectory()) {
      await walkIn(child, ci, fn);
    } else {
      await fn(child, ci, null);
    }
  }
}

/** The runtime's stderr line (Go's fmt.Fprintf(os.Stderr, …)). */
export function logf(line: string): void {
  process.stderr.write(line.endsWith('\n') ? line : line + '\n');
}

/** time.After within a select on ctx.Done(): true when the wait ran out, false when signal ended first. */
export function sleep(ms: number, signal: AbortSignal | null): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
