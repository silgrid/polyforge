// gofs.ts — the Go byte-string and file-tree helpers the lane loader leans
// on (polyforge#286 dev.29 B1); the Go standard library itself (filepath,
// strings, the os reads and their *PathError texts) is pf-core gostd's.
//
// A Go string holding arbitrary bytes (a file's text) is a GoStr: a JS
// string when the bytes are valid UTF-8 (the common case), else the raw
// Uint8Array — the shape A0's gojson encodes as Go encodes a string's bytes.

import { decodeRune, isGoSpace } from '../gostd/text.ts';
import * as gofs from '../gostd/fs.ts';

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
  while (i < j && isGoSpace(runes[i]!)) i++;
  while (j > i && isGoSpace(runes[j - 1]!)) j--;
  if (i === j) return b.subarray(0, 0);
  return b.subarray(starts[i]!, j < runes.length ? starts[j]! : b.length);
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

// --- os -------------------------------------------------------------

export interface GoStat {
  isDir: boolean;
  /** Mode().IsRegular() */
  isRegular: boolean;
  isSymlink: boolean;
}

function statOf(st: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): GoStat {
  return { isDir: st.isDirectory(), isRegular: st.isFile(), isSymlink: st.isSymbolicLink() };
}

/** os.Stat: the stat, or the *PathError thrown. */
export function stat(path: string): GoStat {
  return statOf(gofs.stat(path));
}

/** os.Lstat. */
export function lstat(path: string): GoStat {
  return statOf(gofs.lstat(path));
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
  return gofs.readDir(path).map(({ name, dirent: e }) => ({ name, isDir: e.isDirectory(), isSymlink: e.isSymbolicLink(), isRegular: e.isFile() }));
}
