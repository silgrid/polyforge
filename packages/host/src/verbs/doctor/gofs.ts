import { lstatSync, readdirSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { getSystemErrorMessage } from 'node:util';
import { byteText, errorText } from '@polyforge/kernel';

export const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
export const compareNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// The report uses the filesystem wording, not libuv's syscall and path suffix.
export function failureDetail(err: unknown): string {
  const { code, errno } = err as NodeJS.ErrnoException;
  switch (code) {
    case 'ENOTDIR': return 'not a directory';
    case 'EISDIR': return 'is a directory';
    case 'ELOOP': return 'too many levels of symbolic links';
    case 'ENAMETOOLONG': return 'file name too long';
    case 'EIO': return 'input/output error';
    case 'EBUSY': return 'device or resource busy';
    case 'EEXIST': return 'file exists';
    default: return errno && errno < 0 ? getSystemErrorMessage(errno) : errorText(err);
  }
}

export function pathError(action: string, path: string, cause: unknown): Error {
  return Object.assign(new Error(`${action} ${path}: ${failureDetail(cause)}`, { cause }), { code: (cause as NodeJS.ErrnoException).code });
}

/** A directory entry as os.ReadDir answers it (the entry's own type; a symlink is a symlink). */
export interface DirEntry {
  name: string;
  isDir: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

/** os.ReadDir: the entries sorted by name; a failure is Go's *PathError ("open <dir>: …"). */
export function readDir(dir: string): DirEntry[] {
  try {
    return readdirSync(dir, { encoding: 'buffer', withFileTypes: true })
      .sort((a, b) => Buffer.compare(a.name, b.name))
      .map(d => ({ name: byteText(d.name), isDir: d.isDirectory(), isFile: d.isFile(), isSymlink: d.isSymbolicLink() }));
  } catch (err) {
    throw pathError('open', dir, err);
  }
}

/** os.Lstat (Go's *PathError "lstat <path>: …" on failure). */
export function lstat(path: string): Stats {
  try {
    return lstatSync(path);
  } catch (e) {
    throw pathError('lstat', path, e);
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
    const a = fn(root, null, pathError('lstat', root, e));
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
