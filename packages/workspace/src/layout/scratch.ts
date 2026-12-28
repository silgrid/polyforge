// Times are Unix nanoseconds, as a bigint lstat gives them.
// Node cannot remove relative to an open directory, so a category or batch swapped for a symlink between the listing
// and the removal could lead a removal outside scratch/. Right before each one, the scratch dir must still be the one
// scanned (same dev and inode at the same path), and the category and the batch must be real directories whose realpath
// is exactly their path under it. A violation is reported in skipped, never deleted.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { byteText, diagnosticString } from '@polyforge/kernel';
import { codeOf, diskBytes, layoutEntries, layoutError, missing } from './entries.ts';
import { join, relative, isAbsolute } from 'node:path';
import {
  RawMaxAge, ScratchDir, ScratchKeepDir, ScratchRawDir, ScratchSessionsDir, ScratchTasksDir, SessionsMaxAge, TasksMaxAge, ensureScratchAsync,
} from './workspace.ts';

/** 0001-01-01T00:00:00Z. */
export const ZeroTimeNs = -62135596800n * 1_000_000_000n;

/** What a dispatched task's harness runs with: its own scratch directory and its raw batch. */
export const EnvScratchDir = 'PF_SCRATCH_DIR';
export const EnvScratchRawDir = 'PF_SCRATCH_RAW_DIR';

export interface ScratchReport {
  /** batches past their category's retention, sorted ("raw/<batch>"); with prune: the ones removed */
  stale: string[];
  /** entries outside the layout, sorted; reported only, never removed */
  stray: string[];
  /** "<path>: reason" for entries that could not be judged or removed */
  skipped: string[];
}

/** A seam: tests cannot backdate a ctime, so they judge by mtime alone (return ZeroTimeNs). */
export const scratchSeams: { changeTime: (st: fs.BigIntStats) => bigint } = { changeTime: (st) => st.ctimeNs };

/** How long a batch of each category is kept, in ns. */
const scratchCategories: readonly { dir: string; age: bigint }[] = [
  { dir: ScratchRawDir, age: RawMaxAge },
  { dir: ScratchTasksDir, age: TasksMaxAge },
  { dir: ScratchSessionsDir, age: SessionsMaxAge },
];

function categoryAge(dir: string): bigint {
  for (const c of scratchCategories) if (c.dir === dir) return c.age;
  return -1n;
}

/**
 * The resolved path, or "" when there is none. Anything but a plain directory, a symlink above all, is refused: it is
 * never scanned or pruned.
 */
function scratchRoot(root: string): string {
  const p = join(root, ScratchDir);
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(diskBytes(p), { bigint: true });
  } catch (err) {
    if (missing(err)) return '';
    throw layoutError('lstat', p, err);
  }
  if (!st.isDirectory()) throw new Error(`${p} is not a plain directory (a symlink or a file) — not scanned or pruned`);
  const real = byteText(fs.realpathSync.native(diskBytes(p), { encoding: 'buffer' }));
  return isAbsolute(p) ? real : relative('.', real) || '.';
}

/** By bytes. */
function sortBytes(list: string[]): string[] {
  return list.sort((a, b) => Buffer.compare(diskBytes(a), diskBytes(b)));
}

/**
 * A category's immediate subdirectory is one batch, judged by the newest mtime or ctime of its whole subtree (symlinks
 * not followed); one exactly at the boundary stays. Every entry outside the categories except keep/ is a stray:
 * reported at any age, never removed. Each batch is judged immediately before its removal. An entry that cannot be
 * judged or removed is skipped and reported, never fatal.
 */
export function scratch(root: string, nowNs: bigint, prune: boolean): ScratchReport {
  const rep: ScratchReport = { stale: [], stray: [], skipped: [] };
  const dir = scratchRoot(root);
  if (dir === '') return rep;
  const entries = layoutEntries(dir);
  const anchor = openAnchor(dir);
  for (const e of entries) {
    const name = e.name;
    if (name === ScratchKeepDir && e.dirent.isDirectory()) continue;
    const age = categoryAge(name);
    if (age < 0n || !e.dirent.isDirectory()) {
      // also a category's name taken by a file or a symlink
      rep.stray.push(name);
      continue;
    }
    let batches: { name: string; raw: Buffer; isDir: boolean }[];
    try {
      batches = anchor.readCategory(e.raw, name);
    } catch (err) {
      rep.skipped.push(`${name}: ${(err as Error).message}`);
      continue;
    }
    const cutoff = nowNs - age;
    for (const b of batches) {
      const rel = name + '/' + b.name;
      if (!b.isDir) {
        rep.stray.push(rel); // a loose file or a symlink where a batch belongs
        continue;
      }
      let failure: string | null = null;
      let fresh = false;
      try {
        fresh = changedSince(cutoff, join(dir, name, b.name), Buffer.concat([diskBytes(dir), SLASH, e.raw, SLASH, b.raw]));
      } catch (err) {
        failure = (err as Error).message;
      }
      if (failure === null && !fresh && prune) failure = anchor.removeAll(e.raw, b.raw, rel);
      if (failure !== null) rep.skipped.push(`${rel}: ${failure}`);
      else if (!fresh) rep.stale.push(rel);
    }
  }
  sortBytes(rep.stale);
  sortBytes(rep.stray);
  return rep;
}

const SLASH = Buffer.from('/');

/** Removals within the resolved scratch dir (see the file's head). */
interface Anchor {
  readCategory(rawName: Buffer, name: string): { name: string; raw: Buffer; isDir: boolean }[];
  /** Null on success or when it is already gone, else the error text. */
  removeAll(rawCat: Buffer, rawBatch: Buffer, rel: string): string | null;
}

function openAnchor(dir: string): Anchor {
  // dir itself may be relative
  let absRaw: Buffer;
  let id: fs.BigIntStats;
  try {
    absRaw = fs.realpathSync.native(diskBytes(dir), { encoding: 'buffer' });
    id = fs.statSync(absRaw, { bigint: true });
  } catch (err) {
    throw layoutError('open', dir, err);
  }
  // the JS realpathSync decodes a Buffer path as UTF-8 and loses an invalid byte; realpath(3) does not
  const inside = (p: Buffer): boolean => fs.realpathSync.native(p, { encoding: 'buffer' }).equals(p);
  const sameAnchor = (): boolean => {
    try {
      const now = fs.lstatSync(absRaw, { bigint: true });
      return now.isDirectory() && now.dev === id.dev && now.ino === id.ino && inside(absRaw);
    } catch {
      return false;
    }
  };
  return {
    readCategory(rawName, name) {
      const p = Buffer.concat([absRaw, SLASH, rawName]);
      try {
        if (!sameAnchor() || !inside(p)) throw new Error(`openat ${name}: path escapes from parent`);
        return fs.readdirSync(p, { encoding: 'buffer', withFileTypes: true })
          .sort((a, b) => Buffer.compare(a.name, b.name))
          .map((d) => ({ name: byteText(d.name), raw: d.name, isDir: d.isDirectory() }));
      } catch (err) {
        if (!codeOf(err)) throw err;
        throw layoutError('openat', name, err);
      }
    },
    removeAll(rawCat, rawBatch, rel) {
      const cat = Buffer.concat([absRaw, SLASH, rawCat]);
      const batch = Buffer.concat([cat, SLASH, rawBatch]);
      try {
        if (!sameAnchor()) return `RemoveAll ${rel}: path escapes from parent`;
        for (const p of [cat, batch]) {
          if (!fs.lstatSync(p).isDirectory()) return `RemoveAll ${rel}: not a plain directory (a symlink or a file) — not removed`;
          if (!inside(p)) return `RemoveAll ${rel}: path escapes from parent`;
        }
        fs.rmSync(batch, { recursive: true, force: false });
        return null;
      } catch (err) {
        if (missing(err)) return null;
        return layoutError('RemoveAll', rel, err).message;
      }
    },
  };
}

/** Stops at the first change at or after cutoff. The first error before it is thrown. */
function changedSince(cutoff: bigint, path: string, raw: Buffer): boolean {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(raw, { bigint: true });
  } catch (err) {
    throw layoutError('lstat', path, err);
  }
  const walk = (p: string, pRaw: Buffer, s: fs.BigIntStats, isDir: boolean): boolean => {
    if (s.mtimeNs >= cutoff || scratchSeams.changeTime(s) >= cutoff) return true;
    if (!isDir) return false;
    let ents: fs.Dirent<Buffer>[];
    try {
      ents = fs.readdirSync(pRaw, { encoding: 'buffer', withFileTypes: true });
    } catch (err) {
      throw layoutError('open', p, err);
    }
    ents.sort((a, b) => Buffer.compare(a.name, b.name));
    for (const d of ents) {
      const child = p + '/' + byteText(d.name);
      const childRaw = Buffer.concat([pRaw, SLASH, d.name]);
      let cs: fs.BigIntStats;
      try {
        cs = fs.lstatSync(childRaw, { bigint: true });
      } catch (err) {
        throw layoutError('lstat', child, err);
      }
      if (walk(child, childRaw, cs, d.isDirectory())) return true;
    }
    return false;
  };
  return walk(path, raw, st, st.isDirectory());
}

/** The UTC time as yyyy-mm-dd-hhmmss, which the layout block promises, then the run's id and a unique suffix. */
export function rawBatchName(sourceID: string, nowNs: bigint, suffix: string): string {
  const sec = nowNs / 1_000_000_000n - (nowNs % 1_000_000_000n < 0n ? 1n : 0n);
  const d = new Date(Number(sec) * 1000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const stamp = String(d.getUTCFullYear()).padStart(4, '0') + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + '-' +
    p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds());
  return stamp + '-' + sourceID + '-' + suffix;
}

function randSuffix(): string {
  return randomBytes(4).toString('hex');
}

/**
 * Creates <ws>/scratch/tasks/<taskID>/ and <ws>/scratch/raw/<batch>/. A path that exists as anything but a plain
 * directory is refused, and taskID must be one safe path segment. Async: the engine calls it, where sync fs is not
 * allowed.
 */
export async function taskScratch(ws: string, taskID: string, nowNs: bigint): Promise<{ taskDir: string; rawDir: string }> {
  if (taskID === '' || taskID === '.' || taskID === '..' || /[\\/]/.test(taskID)) {
    throw new Error(`task scratch: ${diagnosticString(taskID)} is not one safe path segment`);
  }
  const { dir } = await ensureScratchAsync(ws);
  const taskDir = join(dir, ScratchTasksDir, taskID);
  let st: fs.BigIntStats | undefined;
  try {
    st = await fsp.lstat(diskBytes(taskDir), { bigint: true });
  } catch (err) {
    if (!missing(err)) throw layoutError('lstat', taskDir, err);
  }
  if (st !== undefined && !st.isDirectory()) throw new Error(`${taskDir} exists and is not a plain directory (a symlink or a file)`);
  await fsp.mkdir(diskBytes(taskDir), { recursive: true, mode: 0o755 }).catch(e => { throw layoutError('mkdir', taskDir, e); });
  const rawDir = join(dir, ScratchRawDir, rawBatchName(taskID, nowNs, randSuffix()));
  await fsp.mkdir(diskBytes(rawDir), { mode: 0o755 }).catch(e => { throw layoutError('mkdir', rawDir, e); });
  return { taskDir, rawDir };
}
