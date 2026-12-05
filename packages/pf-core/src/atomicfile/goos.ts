// goos.ts — the Go os and path/filepath behaviour the atomicfile and
// layout ports need, on POSIX (polyforge#286 dev.29 B2).
//
// - Paths are Go strings (bytes): every fs call gets fsPath(p), the
//   path's bytes (text.ts's surrogate-escape mapping), so a name holding
//   invalid UTF-8 reaches the file it names; a name read from a directory
//   is decoded the same way.
// - fs errors carry Go's *fs.PathError / *os.LinkError wording
//   (config/go/oserr.ts) with the op Go's call reports (os.ReadFile
//   "open"/"read", os.Lstat "lstat", os.Mkdir "mkdir", …).
// - clean/join/dir/base/ext are config/go/filepath.ts's
//   filepath.Clean/Join/Dir/Base/Ext (POSIX), re-exported.
// - mkdirAll, createTemp, rename and evalSymlinks follow os.MkdirAll,
//   os.CreateTemp, os.Rename (its directory pre-check) and
//   filepath.EvalSymlinks (walkSymlinks) step by step, so the error a
//   caller embeds names the same op and path; the *Async twins take the
//   same steps on fs/promises for the async writer.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { decodeGoString, encodeGoString } from '../config/go/text.ts';
import { GoOSError, errnoCode, linkErrorText, pathError } from '../config/go/oserr.ts';

/** A Go string path as the bytes the kernel sees. */
export function fsPath(p: string): Buffer {
  return encodeGoString(p);
}

// filepath.Clean/Join/Dir/Base/Ext (POSIX): the Go-vector-checked ports.
import { clean } from '../config/go/filepath.ts';
export { base, clean, dir, ext, join } from '../config/go/filepath.ts';

/** os.Lstat (throws Go's "lstat <path>: …"). */
export function lstat(p: string): fs.BigIntStats {
  try {
    return fs.lstatSync(fsPath(p), { bigint: true });
  } catch (err) {
    throw pathError('lstat', p, err);
  }
}

/** os.Stat (throws Go's "stat <path>: …"). */
export function stat(p: string): fs.BigIntStats {
  try {
    return fs.statSync(fsPath(p), { bigint: true });
  } catch (err) {
    throw pathError('stat', p, err);
  }
}

/** os.SameFile. */
export function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** os.ReadFile (throws Go's "open <path>: …" or "read <path>: …"). */
export function readFile(p: string): Buffer {
  try {
    return fs.readFileSync(fsPath(p));
  } catch (err) {
    const syscall = (err as { syscall?: unknown }).syscall;
    throw pathError(syscall === 'read' ? 'read' : 'open', p, err);
  }
}

/** One directory entry: its name as a Go string and its bytes, with the dirent type. */
export interface DirEntry {
  readonly name: string;
  readonly raw: Buffer;
  readonly dirent: fs.Dirent<Buffer>;
}

/**
 * os.ReadDir: the entries sorted by name bytes (throws Go's
 * "open <path>: …"; Go opens with O_DIRECTORY, so a non-directory fails
 * the open too). libuv's scandir already sorts by strcmp; the sort is
 * kept explicit.
 */
export function readDir(p: string): DirEntry[] {
  let ents: fs.Dirent<Buffer>[];
  try {
    ents = fs.readdirSync(fsPath(p), { encoding: 'buffer', withFileTypes: true });
  } catch (err) {
    throw pathError('open', p, err);
  }
  return ents
    .map((d) => ({ name: decodeGoString(d.name), raw: d.name, dirent: d }))
    .sort((a, b) => Buffer.compare(a.raw, b.raw));
}

/** os.Mkdir (throws Go's "mkdir <path>: …"). */
export function mkdir(p: string, perm: number): void {
  try {
    fs.mkdirSync(fsPath(p), { mode: perm });
  } catch (err) {
    throw pathError('mkdir', p, err);
  }
}

/** os.MkdirAll, step for step (so its error names the same path). */
export function mkdirAll(p: string, perm: number): void {
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(fsPath(p));
  } catch {
    st = undefined;
  }
  if (st !== undefined) {
    if (st.isDirectory()) return;
    throw pathError('mkdir', p, { code: 'ENOTDIR' });
  }
  let i = p.length - 1;
  while (i >= 0 && p[i] === '/') i--;
  while (i >= 0 && p[i] !== '/') i--;
  if (i < 0) i = 0;
  const parent = p.slice(0, i);
  if (parent.length > 0) mkdirAll(parent, perm);
  try {
    fs.mkdirSync(fsPath(p), { mode: perm });
  } catch (err) {
    try {
      if (fs.lstatSync(fsPath(p)).isDirectory()) return;
    } catch {
      // fall through to the Mkdir error
    }
    throw pathError('mkdir', p, err);
  }
}

/** os.Remove's best effort as the callers use it (error ignored). */
export function removeQuiet(p: string): void {
  try {
    fs.unlinkSync(fsPath(p));
  } catch (err) {
    if (errnoCode(err) === 'EISDIR' || errnoCode(err) === 'EPERM') {
      try {
        fs.rmdirSync(fsPath(p));
      } catch {
        // ignored, as Go's callers ignore os.Remove's error
      }
    }
  }
}

/** Close a descriptor, ignoring the error (Go's f.Close() on a failure path). */
export function closeQuiet(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // ignored
  }
}

/** os.CreateTemp: an open O_RDWR|O_CREATE|O_EXCL 0600 file named prefix + decimal uint32 + suffix. */
export function createTemp(dirPath: string, pattern: string): { fd: number; name: string } {
  if (pattern.includes('/')) {
    throw new GoOSError(`createtemp ${pattern}: pattern contains path separator`, '');
  }
  const star = pattern.lastIndexOf('*');
  const pre = star === -1 ? pattern : pattern.slice(0, star);
  const suffix = star === -1 ? '' : pattern.slice(star + 1);
  const prefix = dirPath.length > 0 && dirPath.endsWith('/') ? dirPath + pre : dirPath + '/' + pre;
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL;
  for (let attempt = 0; ; ) {
    const name = prefix + String(randomBytes(4).readUInt32BE(0)) + suffix;
    try {
      return { fd: fs.openSync(fsPath(name), flags, 0o600), name };
    } catch (err) {
      if (errnoCode(err) === 'EEXIST') {
        if (++attempt < 10000) continue;
        throw new GoOSError(`createtemp ${prefix}*${suffix}: file already exists`, 'EEXIST');
      }
      throw pathError('open', name, err);
    }
  }
}

/** f.Write: the whole buffer (throws Go's "write <name>: …"). */
export function writeAll(fd: number, name: string, data: Uint8Array): void {
  let off = 0;
  try {
    while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off);
  } catch (err) {
    throw pathError('write', name, err);
  }
}

/** os.Rename with its pre-check: a directory at newname is EEXIST (throws Go's "rename <old> <new>: …"). */
export function rename(oldname: string, newname: string): void {
  let fi: fs.BigIntStats | undefined;
  try {
    fi = fs.lstatSync(fsPath(newname), { bigint: true });
  } catch {
    fi = undefined;
  }
  if (fi !== undefined && fi.isDirectory()) {
    let ofi: fs.BigIntStats;
    try {
      ofi = fs.lstatSync(fsPath(oldname), { bigint: true });
    } catch (err) {
      throw new GoOSError(linkErrorText('rename', oldname, newname, err), errnoCode(err));
    }
    if (newname === oldname || !sameFile(fi, ofi)) {
      throw new GoOSError(linkErrorText('rename', oldname, newname, { code: 'EEXIST' }), 'EEXIST');
    }
  }
  try {
    fs.renameSync(fsPath(oldname), fsPath(newname));
  } catch (err) {
    throw new GoOSError(linkErrorText('rename', oldname, newname, err), errnoCode(err));
  }
}

// --- fs/promises twins of mkdirAll / createTemp / writeAll / rename for the
// async writer (writeAsync): the same steps, so the same errors ---

/** os.Mkdir on fs/promises (Go's "mkdir <path>: …"). */
export async function mkdirAsync(p: string, perm: number): Promise<void> {
  try {
    await fsp.mkdir(fsPath(p), { mode: perm });
  } catch (err) {
    throw pathError('mkdir', p, err);
  }
}

/** os.MkdirAll, step for step, on fs/promises. */
export async function mkdirAllAsync(p: string, perm: number): Promise<void> {
  const st = await fsp.stat(fsPath(p)).catch(() => undefined);
  if (st !== undefined) {
    if (st.isDirectory()) return;
    throw pathError('mkdir', p, { code: 'ENOTDIR' });
  }
  let i = p.length - 1;
  while (i >= 0 && p[i] === '/') i--;
  while (i >= 0 && p[i] !== '/') i--;
  if (i < 0) i = 0;
  const parent = p.slice(0, i);
  if (parent.length > 0) await mkdirAllAsync(parent, perm);
  try {
    await fsp.mkdir(fsPath(p), { mode: perm });
  } catch (err) {
    if ((await fsp.lstat(fsPath(p)).catch(() => undefined))?.isDirectory()) return;
    throw pathError('mkdir', p, err);
  }
}

/** os.CreateTemp on fs/promises: the same name pattern, O_EXCL 0600. */
export async function createTempAsync(dirPath: string, pattern: string): Promise<{ fh: fsp.FileHandle; name: string }> {
  if (pattern.includes('/')) {
    throw new GoOSError(`createtemp ${pattern}: pattern contains path separator`, '');
  }
  const star = pattern.lastIndexOf('*');
  const pre = star === -1 ? pattern : pattern.slice(0, star);
  const suffix = star === -1 ? '' : pattern.slice(star + 1);
  const prefix = dirPath.length > 0 && dirPath.endsWith('/') ? dirPath + pre : dirPath + '/' + pre;
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL;
  for (let attempt = 0; ; ) {
    const name = prefix + String(randomBytes(4).readUInt32BE(0)) + suffix;
    try {
      return { fh: await fsp.open(fsPath(name), flags, 0o600), name };
    } catch (err) {
      if (errnoCode(err) === 'EEXIST') {
        if (++attempt < 10000) continue;
        throw new GoOSError(`createtemp ${prefix}*${suffix}: file already exists`, 'EEXIST');
      }
      throw pathError('open', name, err);
    }
  }
}

/** f.Write on a FileHandle: the whole buffer (throws Go's "write <name>: …"). */
export async function writeAllAsync(fh: fsp.FileHandle, name: string, data: Uint8Array): Promise<void> {
  let off = 0;
  try {
    while (off < data.length) off += (await fh.write(data, off, data.length - off)).bytesWritten;
  } catch (err) {
    throw pathError('write', name, err);
  }
}

/** os.Rename with its directory pre-check, on fs/promises. */
export async function renameAsync(oldname: string, newname: string): Promise<void> {
  const fi = await fsp.lstat(fsPath(newname), { bigint: true }).catch(() => undefined);
  if (fi !== undefined && fi.isDirectory()) {
    let ofi: fs.BigIntStats;
    try {
      ofi = await fsp.lstat(fsPath(oldname), { bigint: true });
    } catch (err) {
      throw new GoOSError(linkErrorText('rename', oldname, newname, err), errnoCode(err));
    }
    if (newname === oldname || !sameFile(fi, ofi)) {
      throw new GoOSError(linkErrorText('rename', oldname, newname, { code: 'EEXIST' }), 'EEXIST');
    }
  }
  try {
    await fsp.rename(fsPath(oldname), fsPath(newname));
  } catch (err) {
    throw new GoOSError(linkErrorText('rename', oldname, newname, err), errnoCode(err));
  }
}

/** os.Remove's best effort on fs/promises (error ignored). */
export async function removeQuietAsync(p: string): Promise<void> {
  try {
    await fsp.unlink(fsPath(p));
  } catch (err) {
    if (errnoCode(err) === 'EISDIR' || errnoCode(err) === 'EPERM') await fsp.rmdir(fsPath(p)).catch(() => {});
  }
}

/** os.Readlink (throws Go's "readlink <path>: …"). */
function readlink(p: string): string {
  try {
    return decodeGoString(fs.readlinkSync(fsPath(p), { encoding: 'buffer' }));
  } catch (err) {
    throw pathError('readlink', p, err);
  }
}

/**
 * filepath.EvalSymlinks (POSIX: walkSymlinks). A relative path stays
 * relative unless a link is absolute; the errors are the Lstat/Readlink
 * PathErrors of the component that failed, a bare "not a directory" for a
 * non-directory followed by more path, or "EvalSymlinks: too many links".
 */
export function evalSymlinks(path: string): string {
  let volLen = 0;
  if (volLen < path.length && path[volLen] === '/') volLen++;
  let vol = path.slice(0, volLen);
  let dest = vol;
  let linksWalked = 0;
  for (let start = volLen, end = volLen; start < path.length; start = end) {
    while (start < path.length && path[start] === '/') start++;
    end = start;
    while (end < path.length && path[end] !== '/') end++;
    if (end === start) break;
    const comp = path.slice(start, end);
    if (comp === '.') continue;
    if (comp === '..') {
      let r: number;
      for (r = dest.length - 1; r >= volLen; r--) if (dest[r] === '/') break;
      if (r < volLen || dest.slice(r + 1) === '..') {
        if (dest.length > volLen) dest += '/';
        dest += '..';
      } else {
        dest = dest.slice(0, r);
      }
      continue;
    }
    if (dest.length > 0 && dest[dest.length - 1] !== '/') dest += '/';
    dest += comp;
    const fi = lstat(dest);
    if (!fi.isSymbolicLink()) {
      if (!fi.isDirectory() && end < path.length) throw new GoOSError('not a directory', 'ENOTDIR');
      continue;
    }
    linksWalked++;
    if (linksWalked > 255) throw new Error('EvalSymlinks: too many links');
    const link = readlink(dest);
    path = link + path.slice(end);
    if (link.length > 0 && link[0] === '/') {
      dest = '/';
      end = 1;
      vol = '/';
      volLen = 1;
    } else {
      let r: number;
      for (r = dest.length - 1; r >= volLen; r--) if (dest[r] === '/') break;
      dest = r < volLen ? vol : dest.slice(0, r);
      end = 0;
    }
  }
  return clean(dest);
}
