// gofs.ts — the Go standard library behaviour the lane loader leans on
// (polyforge#286 dev.29 B1): path/filepath on Linux (Clean, Join, Dir,
// Base, IsAbs), the os file reads with Go's *PathError texts
// (`open <path>: no such file or directory`), and the strings/unicode
// helpers whose Go semantics differ from JS (TrimSpace, sort order).
//
// A Go string holding arbitrary bytes (a file's text) is a GoStr: a JS
// string when the bytes are valid UTF-8 (the common case), else the raw
// Uint8Array — the shape A0's gojson encodes as Go encodes a string's bytes.
// Known gap: file names are JS strings (Node decodes them as UTF-8), so a
// name that is not UTF-8 is not reproduced.

import * as fs from 'node:fs';

/** A Go string's bytes: a JS string when valid UTF-8, else the raw bytes. */
export type GoStr = string | Uint8Array;

const utf8 = new TextEncoder();
const strictUTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes of a GoStr. */
export function bytesOf(s: GoStr): Uint8Array {
  return typeof s === 'string' ? utf8.encode(s) : s;
}

/** A GoStr of bytes: a string when they are valid UTF-8. */
export function goStr(b: Uint8Array): GoStr {
  try {
    return strictUTF8.decode(b);
  } catch {
    return b;
  }
}

/** Go's string comparison: byte order of the UTF-8, i.e. code point order. */
export function compareGo(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    // a surrogate (an astral code point) sorts above every BMP unit
    if (x >= 0xd800 && x <= 0xdfff) x += 0x10000;
    if (y >= 0xd800 && y <= 0xdfff) y += 0x10000;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** sort.Strings: a sorted copy. */
export function sortedStrings(xs: Iterable<string>): string[] {
  return [...xs].sort(compareGo);
}

// --- unicode / strings ---------------------------------------------------

/** unicode.IsSpace. */
export function isSpace(r: number): boolean {
  if (r <= 0xff) return r === 0x20 || (r >= 0x09 && r <= 0x0d) || r === 0x85 || r === 0xa0;
  return r === 0x1680 || (r >= 0x2000 && r <= 0x200a) || r === 0x2028 || r === 0x2029 || r === 0x202f || r === 0x205f || r === 0x3000;
}

/** strings.TrimSpace of a (valid UTF-16) string. */
export function trimSpace(s: string): string {
  const cps = [...s];
  let i = 0;
  let j = cps.length;
  while (i < j && isSpace(cps[i]!.codePointAt(0)!)) i++;
  while (j > i && isSpace(cps[j - 1]!.codePointAt(0)!)) j--;
  return cps.slice(i, j).join('');
}

/**
 * utf8.DecodeRune at b[i]: [rune, width]; an invalid or short sequence is
 * [0xfffd, 1], as Go decodes it.
 */
export function decodeRune(b: Uint8Array, i: number): [number, number] {
  const c0 = b[i]!;
  if (c0 < 0x80) return [c0, 1];
  const need = c0 >= 0xc2 && c0 <= 0xdf ? 2 : c0 >= 0xe0 && c0 <= 0xef ? 3 : c0 >= 0xf0 && c0 <= 0xf4 ? 4 : 0;
  if (need === 0 || i + need > b.length) return [0xfffd, 1];
  let lo = 0x80;
  let hi = 0xbf;
  if (c0 === 0xe0) lo = 0xa0;
  else if (c0 === 0xed) hi = 0x9f;
  else if (c0 === 0xf0) lo = 0x90;
  else if (c0 === 0xf4) hi = 0x8f;
  const c1 = b[i + 1]!;
  if (c1 < lo || c1 > hi) return [0xfffd, 1];
  let r = need === 2 ? c0 & 0x1f : need === 3 ? c0 & 0x0f : c0 & 0x07;
  r = (r << 6) | (c1 & 0x3f);
  for (let k = 2; k < need; k++) {
    const c = b[i + k]!;
    if (c < 0x80 || c > 0xbf) return [0xfffd, 1];
    r = (r << 6) | (c & 0x3f);
  }
  return [r, need];
}

/** strings.TrimSpace over a Go string's bytes. */
export function trimSpaceBytes(b: Uint8Array): Uint8Array {
  const starts: number[] = [];
  const runes: number[] = [];
  for (let i = 0; i < b.length; ) {
    const [r, w] = decodeRune(b, i);
    starts.push(i);
    runes.push(r);
    i += w;
  }
  let i = 0;
  let j = runes.length;
  while (i < j && isSpace(runes[i]!)) i++;
  while (j > i && isSpace(runes[j - 1]!)) j--;
  if (i === j) return b.subarray(0, 0);
  return b.subarray(starts[i]!, j < runes.length ? starts[j]! : b.length);
}

/** strings.TrimRight(s, cutset) for an ASCII cutset. */
export function trimRightASCII(s: string, cutset: string): string {
  let j = s.length;
  while (j > 0 && cutset.includes(s[j - 1]!)) j--;
  return s.slice(0, j);
}

/** strings.TrimRight over bytes for an ASCII cutset. */
export function trimRightBytes(b: Uint8Array, cutset: string): Uint8Array {
  let j = b.length;
  while (j > 0 && cutset.includes(String.fromCharCode(b[j - 1]!))) j--;
  return b.subarray(0, j);
}

/** bytes.Index. */
export function indexBytes(b: Uint8Array, sub: Uint8Array, from = 0): number {
  outer: for (let i = from; i + sub.length <= b.length; i++) {
    for (let k = 0; k < sub.length; k++) if (b[i + k] !== sub[k]) continue outer;
    return i;
  }
  return -1;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// --- path/filepath (Linux) ----------------------------------------------

/** path.Clean / filepath.Clean on Linux. */
export function clean(p: string): string {
  if (p === '') return '.';
  const rooted = p[0] === '/';
  const n = p.length;
  let out = rooted ? '/' : '';
  let r = 0;
  let dotdot = out.length;
  if (rooted) r = 1;
  while (r < n) {
    if (p[r] === '/') {
      r++;
    } else if (p[r] === '.' && (r + 1 === n || p[r + 1] === '/')) {
      r++;
    } else if (p[r] === '.' && p[r + 1] === '.' && (r + 2 === n || p[r + 2] === '/')) {
      r += 2;
      if (out.length > dotdot) {
        let w = out.length - 1;
        while (w > dotdot && out[w] !== '/') w--;
        out = out.slice(0, w);
      } else if (!rooted) {
        if (out.length > 0) out += '/';
        out += '..';
        dotdot = out.length;
      }
    } else {
      if ((rooted && out.length !== 1) || (!rooted && out.length !== 0)) out += '/';
      while (r < n && p[r] !== '/') out += p[r++];
    }
  }
  if (out === '') return '.';
  return out;
}

/** filepath.Join. */
export function join(...elems: string[]): string {
  const parts = elems.filter((e) => e !== '');
  if (parts.length === 0) return '';
  return clean(parts.join('/'));
}

/** filepath.Base. */
export function base(p: string): string {
  if (p === '') return '.';
  while (p.length > 0 && p[p.length - 1] === '/') p = p.slice(0, -1);
  const i = p.lastIndexOf('/');
  if (i >= 0) p = p.slice(i + 1);
  if (p === '') return '/';
  return p;
}

/** filepath.Dir. */
export function dir(p: string): string {
  const i = p.lastIndexOf('/');
  const d = clean(p.slice(0, i + 1));
  return d;
}

/** filepath.IsAbs. */
export function isAbs(p: string): boolean {
  return p.startsWith('/');
}

// --- os ---------------------------------------------------------------

/** syscall.Errno texts (Linux), by Node's error code. */
const ERRNO_TEXT: Record<string, string> = {
  EPERM: 'operation not permitted',
  ENOENT: 'no such file or directory',
  EIO: 'input/output error',
  ENXIO: 'no such device or address',
  EBADF: 'bad file descriptor',
  EAGAIN: 'resource temporarily unavailable',
  ENOMEM: 'cannot allocate memory',
  EACCES: 'permission denied',
  EBUSY: 'device or resource busy',
  EEXIST: 'file exists',
  ENODEV: 'no such device',
  ENOTDIR: 'not a directory',
  EISDIR: 'is a directory',
  EINVAL: 'invalid argument',
  ENFILE: 'too many open files in system',
  EMFILE: 'too many open files',
  EFBIG: 'file too large',
  ENOSPC: 'no space left on device',
  EROFS: 'read-only file system',
  ENAMETOOLONG: 'file name too long',
  ELOOP: 'too many levels of symbolic links',
  EOVERFLOW: 'value too large for defined data type',
};

/** An os *PathError: `.message` is Go's err.Error(); `.code` Node's errno code. */
export class GoPathError extends Error {
  readonly op: string;
  readonly path: string;
  readonly code: string;
  constructor(op: string, path: string, code: string, errno?: number) {
    const text = ERRNO_TEXT[code] ?? (errno !== undefined ? `errno ${-errno}` : code);
    super(`${op} ${path}: ${text}`);
    this.name = 'GoPathError';
    this.op = op;
    this.path = path;
    this.code = code;
  }
}

function pathError(defaultOp: string, path: string, e: unknown): GoPathError {
  const err = e as NodeJS.ErrnoException;
  if (typeof err?.code !== 'string') throw e;
  let op = defaultOp;
  switch (err.syscall) {
    case 'open':
    case 'read':
    case 'stat':
    case 'lstat':
      op = err.syscall;
      break;
    case 'scandir':
      // os.ReadDir opens the directory with O_DIRECTORY: every failure is the open's
      op = 'open';
      break;
  }
  return new GoPathError(op, path, err.code, err.errno);
}

/** os.IsNotExist. */
export function isNotExist(e: unknown): boolean {
  return e instanceof GoPathError && e.code === 'ENOENT';
}

export interface GoStat {
  isDir: boolean;
  /** Mode().IsRegular() */
  isRegular: boolean;
  isSymlink: boolean;
}

function statOf(st: fs.Stats): GoStat {
  return { isDir: st.isDirectory(), isRegular: st.isFile(), isSymlink: st.isSymbolicLink() };
}

/** os.Stat: the stat, or the *PathError thrown. */
export function stat(path: string): GoStat {
  try {
    return statOf(fs.statSync(path));
  } catch (e) {
    throw pathError('stat', path, e);
  }
}

/** os.Lstat. */
export function lstat(path: string): GoStat {
  try {
    return statOf(fs.lstatSync(path));
  } catch (e) {
    throw pathError('lstat', path, e);
  }
}

/** The error os.Stat answers (null when it succeeds). */
export function statErr(path: string): GoPathError | null {
  try {
    fs.statSync(path);
    return null;
  } catch (e) {
    return pathError('stat', path, e);
  }
}

/** os.ReadFile. */
export function readFile(path: string): Uint8Array {
  try {
    return fs.readFileSync(path);
  } catch (e) {
    throw pathError('open', path, e);
  }
}

export interface GoDirEntry {
  name: string;
  /** DirEntry.IsDir: the entry's own type (a symlink is not a dir) */
  isDir: boolean;
  isSymlink: boolean;
  isRegular: boolean;
}

/** os.ReadDir: the entries sorted by name. */
export function readDir(path: string): GoDirEntry[] {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(path, { withFileTypes: true });
  } catch (e) {
    throw pathError('open', path, e);
  }
  return ents
    .map((e) => ({ name: e.name, isDir: e.isDirectory(), isSymlink: e.isSymbolicLink(), isRegular: e.isFile() }))
    .sort((a, b) => compareGo(a.name, b.name));
}
