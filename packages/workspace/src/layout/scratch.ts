// scratch.ts — scratch/'s category scan and prune, and the scratch
// directories of one background task (a port of
// internal/polyforge/workspace/layout.go's Scratch, scratch_task.go and
// ctime_linux.go).
//
// Times are Go time.Time values as Unix nanoseconds (bigint): mtimeNs and
// ctimeNs of a bigint lstat. ZeroTimeNs is Go's zero time.Time.
//
// The removal anchor: Go removes every stale batch through an os.Root
// opened at the resolved scratch dir, so a category or batch swapped for
// a symlink between the listing and the removal can never lead a
// RemoveAll outside scratch/. Node has no os.Root (no openat/unlinkat),
// so the anchor is emulated: immediately before each removal the scratch
// dir must still be the directory scanned (same dev/inode at the same
// resolved path), and the category and the batch must be real
// directories — not symlinks — whose realpath is exactly their path under
// the resolved scratch dir. A violation is reported in skipped, never a
// deletion. The emulation narrows the window to the instant between that
// check and rmSync (which never follows symlinks); os.Root closes it.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { byteText, diagnosticString } from '@polyforge/kernel';
import { codeOf, diskBytes, layoutEntries, layoutError, missing } from './entries.ts';
import { join, relative, isAbsolute } from 'node:path';
import {
  RawMaxAge, ScratchDir, ScratchKeepDir, ScratchRawDir, ScratchSessionsDir, ScratchTasksDir, SessionsMaxAge, TasksMaxAge, ensureScratchAsync,
} from './workspace.ts';

/** Go's zero time.Time (0001-01-01T00:00:00Z) as Unix nanoseconds. */
export const ZeroTimeNs = -62135596800n * 1_000_000_000n;

/**
 * EnvScratchDir / EnvScratchRawDir are the environment variables a
 * dispatched task's harness runs with: its own scratch directory and its
 * raw batch.
 */
export const EnvScratchDir = 'PF_SCRATCH_DIR';
export const EnvScratchRawDir = 'PF_SCRATCH_RAW_DIR';

/** ScratchReport is the outcome of a scratch/ scan or prune. */
export interface ScratchReport {
  /** batches past their category's retention, sorted ("raw/<batch>"); with prune: the ones removed */
  stale: string[];
  /** entries outside the layout, sorted — reported only, never removed */
  stray: string[];
  /** "<path>: reason" for entries that could not be judged or removed */
  skipped: string[];
}

/** changeTime (ctime_linux.go / ctime_other.go): the inode change time on linux, the zero time elsewhere. */
function changeTime(st: fs.BigIntStats): bigint {
  return process.platform === 'linux' ? st.ctimeNs : ZeroTimeNs;
}

/**
 * Go's ChangeTime variable: a seam only so tests — which cannot backdate a
 * ctime — can judge by mtime alone (return ZeroTimeNs).
 */
export const scratchSeams: { changeTime: (st: fs.BigIntStats) => bigint } = { changeTime };

/** scratch/'s one category table: each fixed subdirectory and how long one of its batches is kept (ns). */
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
 * scratchRoot answers the resolved path of <root>/scratch, or "" when
 * there is none. Anything but a plain directory — a symlink above all —
 * is refused: it is never scanned or pruned.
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

/** Go's ordering of a stale/stray list: sort.Strings, by bytes. */
function sortBytes(list: string[]): string[] {
  return list.sort((a, b) => Buffer.compare(diskBytes(a), diskBytes(b)));
}

/**
 * scratch answers — and, with prune, removes — the scratch/ batches past
 * their category's retention at nowNs. A category's immediate
 * subdirectory is one batch; every entry outside the categories but the
 * directory keep/, which is never entered, is a stray, reported only, at
 * any age, never removed. A batch is judged by
 * the newest change of its whole subtree — the later of mtime and ctime of
 * every path under it, symlinks not followed — and is stale strictly
 * before its category's cutoff (a batch exactly at the boundary stays).
 * Each batch is judged immediately before its removal. Removals go
 * through the emulated anchor (header comment). The category roots are
 * never removed. An entry that cannot be judged or removed is skipped and
 * reported, never fatal. A workspace without scratch/ has none.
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
      // a loose file or an unknown directory at the top level, or a
      // category name occupied by a file or a symlink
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

/** The emulated os.Root at the resolved scratch dir (header comment). */
interface Anchor {
  /** Root.Open(name) + File.ReadDir(-1): the category's entries (Go: "openat <name>: …" on a failure). */
  readCategory(rawName: Buffer, name: string): { name: string; raw: Buffer; isDir: boolean }[];
  /** Root.RemoveAll("<cat>/<batch>"): null on success or when it is already gone, else the error text. */
  removeAll(rawCat: Buffer, rawBatch: Buffer, rel: string): string | null;
}

function openAnchor(dir: string): Anchor {
  // the anchor is the resolved scratch dir's absolute path and identity
  // (dir itself may be relative: evalSymlinks keeps a relative root so)
  let absRaw: Buffer;
  let id: fs.BigIntStats;
  try {
    absRaw = fs.realpathSync.native(diskBytes(dir), { encoding: 'buffer' });
    id = fs.statSync(absRaw, { bigint: true });
  } catch (err) {
    throw layoutError('open', dir, err);
  }
  // realpath(3) itself: the JS realpathSync decodes a Buffer path as UTF-8
  // and loses an invalid byte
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
        if (missing(err)) return null; // Root.RemoveAll of a vanished name succeeds
        return layoutError('RemoveAll', rel, err).message;
      }
    },
  };
}

/**
 * changedSince walks path (filepath.WalkDir: lexical order, symlinks not
 * followed) up to the first mtime or ctime at or after cutoff and answers
 * whether there is one. The first error before it stops the walk and is
 * thrown with Go's wording: the root's "lstat <path>: …", a directory's
 * "open <path>: …", an entry's "lstat <path>: …".
 */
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

/**
 * rawBatchName answers one raw batch's directory name: the UTC time as
 * yyyy-mm-dd-hhmmss (the layout block's convention), the writing run's id
 * and a unique suffix.
 */
export function rawBatchName(sourceID: string, nowNs: bigint, suffix: string): string {
  const sec = nowNs / 1_000_000_000n - (nowNs % 1_000_000_000n < 0n ? 1n : 0n);
  const d = new Date(Number(sec) * 1000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const stamp = String(d.getUTCFullYear()).padStart(4, '0') + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + '-' +
    p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds());
  return stamp + '-' + sourceID + '-' + suffix;
}

/** randSuffix answers a short unique suffix (8 lowercase hex digits). */
function randSuffix(): string {
  return randomBytes(4).toString('hex');
}

/**
 * taskScratch creates the scratch directories of the background task
 * taskID in the workspace ws and answers both absolute paths:
 * <ws>/scratch/tasks/<taskID>/ and
 * <ws>/scratch/raw/<yyyy-mm-dd-hhmmss>-<taskID>-<unique suffix>/. scratch/ and its
 * categories are created as needed (ensureScratch); a scratch, a category
 * or a task dir that exists as anything but a plain directory is refused.
 * taskID must be one safe path segment (no separator, no "." or "..").
 * Async (fs/promises): the engine calls it, where sync fs is not allowed.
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
