// Node cannot remove relative to an open directory, so a swapped symlink could lead a removal outside scratch/:
// right before each one, the same inode, real directories and their realpath are checked.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { byteText, diagnosticString } from '@polyforge/kernel';
import { codeOf, diskBytes, layoutEntries, layoutError, missing } from './entries.ts';
import { join, relative, isAbsolute } from 'node:path';
import {
  RawMaxAge, ScratchDir, ScratchKeepDir, ScratchRawDir, ScratchSessionsDir, ScratchTasksDir, SessionsMaxAge, TasksMaxAge, ensureScratchAsync,
} from './workspace.ts';

export const ZeroTimeNs = -62135596800n * 1_000_000_000n;

export const EnvScratchDir = 'PF_SCRATCH_DIR';
export const EnvScratchRawDir = 'PF_SCRATCH_RAW_DIR';

export interface ScratchReport {
  stale: string[];
  stray: string[];
  skipped: string[];
}

export const scratchSeams: { changeTime: (st: fs.BigIntStats) => bigint } = { changeTime: (st) => st.ctimeNs };

const scratchCategories: readonly { dir: string; age: bigint }[] = [
  { dir: ScratchRawDir, age: RawMaxAge },
  { dir: ScratchTasksDir, age: TasksMaxAge },
  { dir: ScratchSessionsDir, age: SessionsMaxAge },
];

function categoryAge(dir: string): bigint {
  for (const c of scratchCategories) if (c.dir === dir) return c.age;
  return -1n;
}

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

function sortBytes(list: string[]): string[] {
  return list.sort((a, b) => Buffer.compare(diskBytes(a), diskBytes(b)));
}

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
        rep.stray.push(rel);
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

interface Anchor {
  readCategory(rawName: Buffer, name: string): { name: string; raw: Buffer; isDir: boolean }[];
  removeAll(rawCat: Buffer, rawBatch: Buffer, rel: string): string | null;
}

function openAnchor(dir: string): Anchor {
  let absRaw: Buffer;
  let id: fs.BigIntStats;
  try {
    absRaw = fs.realpathSync.native(diskBytes(dir), { encoding: 'buffer' });
    id = fs.statSync(absRaw, { bigint: true });
  } catch (err) {
    throw layoutError('open', dir, err);
  }
  // The JS realpathSync decodes a Buffer path as UTF-8 and loses an invalid byte; realpath(3) does not.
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

/** Async: the engine calls it, where sync fs is not allowed. */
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
