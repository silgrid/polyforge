// gofs.ts — the few Go os/filepath behaviors the doctor's rows quote or
// depend on (polyforge#286 dev.29 C8): *fs.PathError wording
// (`<op> <path>: <strerror>`), os.ReadDir (sorted by name, the entries'
// own type — no symlink followed), filepath.WalkDir (lexical order, no
// symlink followed, an error stops the walk unless the callback skips it)
// and FileMode's String.

import { lstatSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '@polyforge/pf-core/errors';

/** glibc strerror texts Go's syscall.Errno.Error() answers on linux. */
const STRERROR: Record<string, string> = {
  ENOENT: 'no such file or directory',
  ENOTDIR: 'not a directory',
  EISDIR: 'is a directory',
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  EEXIST: 'file exists',
  ELOOP: 'too many levels of symbolic links',
  ENAMETOOLONG: 'file name too long',
  EINVAL: 'invalid argument',
  ENOSPC: 'no space left on device',
  EROFS: 'read-only file system',
  EBUSY: 'device or resource busy',
  ENOTEMPTY: 'directory not empty',
  EXDEV: 'invalid cross-device link',
  EMFILE: 'too many open files',
  EIO: 'input/output error',
  EBADF: 'bad file descriptor',
  EAGAIN: 'resource temporarily unavailable',
  EDQUOT: 'disk quota exceeded',
};

/** The errno code of a Node fs error ("" when it carries none). */
export function errnoCode(err: unknown): string {
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : '';
}

/** os.IsNotExist. */
export function isNotExist(err: unknown): boolean {
  return errnoCode(err) === 'ENOENT';
}

/** The strerror text of err (the error's own message when its code is not mapped or it has none). */
export function strerror(err: unknown): string {
  const text = STRERROR[errnoCode(err)];
  if (text !== undefined) return text;
  return errorText(err);
}

/** An Error whose message is Go's *fs.PathError text; code kept for os.IsNotExist. */
export class PathError extends Error {
  readonly code: string;
  constructor(op: string, path: string, err: unknown) {
    super(errnoCode(err) === '' && err instanceof PathError ? err.message : `${op} ${path}: ${strerror(err)}`);
    this.name = 'PathError';
    this.code = errnoCode(err);
  }
}

/** A directory entry as os.ReadDir answers it (the entry's own type; a symlink is a symlink). */
export interface DirEntry {
  name: string;
  isDir: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

function entry(d: Dirent): DirEntry {
  return { name: d.name, isDir: d.isDirectory(), isFile: d.isFile(), isSymlink: d.isSymbolicLink() };
}

/** Go byte order of two names (os.ReadDir sorts by name). */
export function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** os.ReadDir: the entries sorted by name; a failure is a PathError ("open <dir>: …"). */
export function readDir(dir: string): DirEntry[] {
  let ents: Dirent[];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    throw new PathError('open', dir, e);
  }
  return ents.map(entry).sort((a, b) => byteCompare(a.name, b.name));
}

/** os.Lstat (a PathError "lstat <path>: …" on failure). */
export function lstat(path: string): Stats {
  try {
    return lstatSync(path);
  } catch (e) {
    throw new PathError('lstat', path, e);
  }
}

/** What a WalkDir callback answers: nothing, skip this directory, or stop with an error. */
export const SkipDir = Symbol('SkipDir');
export type WalkAnswer = void | typeof SkipDir | Error;

/**
 * filepath.WalkDir: root first, then each directory's entries in lexical
 * order; symlinks are reported, never followed. fn sees (path, entry,
 * err): err non-null when root's lstat or a directory's read failed (for a
 * directory read failure fn is called a second time with the entry and
 * the error, as Go does). An Error answer stops the walk and is returned;
 * SkipDir on a directory skips it.
 */
export function walkDir(root: string, fn: (path: string, e: DirEntry | null, err: Error | null) => WalkAnswer): Error | null {
  let st: Stats;
  try {
    st = lstatSync(root);
  } catch (e) {
    const a = fn(root, null, new PathError('lstat', root, e));
    return a instanceof Error ? a : null;
  }
  const rootEntry: DirEntry = { name: root.split('/').pop() ?? root, isDir: st.isDirectory(), isFile: st.isFile(), isSymlink: st.isSymbolicLink() };
  const a = walk(root, rootEntry, fn);
  return a instanceof Error ? a : null;
}

function walk(path: string, d: DirEntry, fn: (path: string, e: DirEntry | null, err: Error | null) => WalkAnswer): WalkAnswer {
  const a = fn(path, d, null);
  if (a !== undefined || !d.isDir) {
    if (a === SkipDir && d.isDir) return undefined;
    return a;
  }
  let ents: DirEntry[];
  try {
    ents = readDir(path);
  } catch (e) {
    const b = fn(path, d, e as Error);
    if (b === SkipDir && d.isDir) return undefined;
    if (b !== undefined) return b;
    return undefined;
  }
  for (const c of ents) {
    const r = walk(join(path, c.name), c, fn);
    if (r !== undefined) {
      if (r === SkipDir) break;
      return r;
    }
  }
  return undefined;
}

/** FileMode.String() of a Node mode: the type letters Go prints, then rwxrwxrwx. */
export function goModeString(mode: number, perm = false): string {
  let s = '';
  if (!perm) {
    const t = mode & 0o170000;
    if (t === 0o040000) s += 'd';
    if (t === 0o120000) s += 'L';
    if (t === 0o060000 || t === 0o020000) s += 'D';
    if (t === 0o010000) s += 'p';
    if (t === 0o140000) s += 'S';
    if (mode & 0o4000) s += 'u';
    if (mode & 0o2000) s += 'g';
    if (t === 0o020000) s += 'c';
    if (mode & 0o1000) s += 't';
  }
  if (s === '') s = '-';
  const rwx = 'rwxrwxrwx';
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? rwx[i] : '-';
  return s;
}
