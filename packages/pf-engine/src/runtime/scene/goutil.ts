// goutil.ts — the small Go-library behaviours the scene port needs (polyforge#286 dev.29 D1f). Not a Go file: the
// os error wording, strconv.Quote, filepath.Walk/Clean, strings.Fields/Cut, sort.Strings' byte order, a time.Duration
// text and the UnixNano-in-base-36 suffix the quarantine and the adopt store name their siblings with. Internal to
// this module (index.ts does not export it).

import * as fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { gotext } from '@polyforge/pf-core/config';

/** Go's %v of an error (the message), or String(x) of anything else thrown. */
export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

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
  EIO: 'input/output error',
};

/** The errno code of a node fs error ("" when none). */
export function errnoCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
}

/** An os error with Go's wording that keeps node's errno code (os.IsNotExist reads it). */
export class GoOSError extends Error {
  readonly code: string;
  constructor(message: string, code: string, cause: unknown) {
    super(message, { cause });
    this.name = 'GoOSError';
    this.code = code;
  }
}

function strerror(e: unknown): string {
  return STRERROR[errnoCode(e)] ?? errText(e);
}

/** Go's *fs.PathError: `<op> <path>: <strerror>`. */
export function pathError(op: string, p: string, e: unknown): GoOSError {
  if (e instanceof GoOSError) return e;
  return new GoOSError(`${op} ${p}: ${strerror(e)}`, errnoCode(e), e);
}

/** Go's *os.LinkError: `<op> <old> <new>: <strerror>`. */
export function linkError(op: string, from: string, to: string, e: unknown): GoOSError {
  return new GoOSError(`${op} ${from} ${to}: ${strerror(e)}`, errnoCode(e), e);
}

/** os.IsNotExist over a node or Go-worded error. */
export function isNotExist(e: unknown): boolean {
  return errnoCode(e) === 'ENOENT';
}

/** os.Rename with Go's error wording. */
export async function rename(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to);
  } catch (e) {
    throw linkError('rename', from, to, e);
  }
}

/** os.RemoveAll: nil for a missing path. */
export async function removeAll(p: string): Promise<void> {
  try {
    await fsp.rm(p, { recursive: true, force: true });
  } catch (e) {
    throw pathError('unlinkat', p, e);
  }
}

/** os.MkdirAll(p, perm). */
export async function mkdirAll(p: string, perm: number): Promise<void> {
  try {
    await fsp.mkdir(p, { recursive: true, mode: perm });
  } catch (e) {
    throw pathError('mkdir', p, e);
  }
}

/** os.ReadFile with Go's wording (a directory is `read <p>: is a directory`). */
export async function readFile(p: string): Promise<Buffer> {
  try {
    return await fsp.readFile(p);
  } catch (e) {
    throw pathError(errnoCode(e) === 'EISDIR' ? 'read' : 'open', p, e);
  }
}

/** os.Stat; null on any error (the callers only test err == nil). */
export async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fsp.stat(p);
  } catch {
    return null;
  }
}

/** sort.Strings' order: the strings' UTF-8 bytes. */
export function byteCompare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** filepath.Clean (posix). */
export function clean(p: string): string {
  const n = path.posix.normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

/** strings.TrimSpace. */
export const trimSpace: (s: string) => string = gotext.trimSpace;

/** strings.Fields: the runs of non-space characters. */
export function fields(s: string): string[] {
  return s.split(/[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u).filter((x) => x !== '');
}

/** strings.Cut. */
export function cut(s: string, sep: string): [before: string, after: string, found: boolean] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, '', false] : [s.slice(0, i), s.slice(i + sep.length), true];
}

const printable = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;

/** strconv.Quote (the %q of a string). */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\') out += '\\' + ch;
    else if (cp === 0xfffd || (cp < 0x7f && cp >= 0x20) || (cp > 0x7f && printable.test(ch))) out += ch;
    else if (cp === 7) out += '\\a';
    else if (cp === 8) out += '\\b';
    else if (cp === 0xc) out += '\\f';
    else if (cp === 0xa) out += '\\n';
    else if (cp === 0xd) out += '\\r';
    else if (cp === 9) out += '\\t';
    else if (cp === 0xb) out += '\\v';
    else if (cp < 0x20 || cp === 0x7f) out += '\\x' + cp.toString(16).padStart(2, '0');
    else if (cp < 0x10000) out += '\\u' + cp.toString(16).padStart(4, '0');
    else out += '\\U' + cp.toString(16).padStart(8, '0');
  }
  return out + '"';
}

/** time.Duration.String() of a whole number of milliseconds. */
export function durationText(ms: number): string {
  if (ms === 0) return '0s';
  if (ms < 1000) return `${ms}ms`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = (ms % 60_000) / 1000;
  const sec = `${s}`.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + 's';
  if (h > 0) return `${h}h${m}m${sec}`;
  if (m > 0) return `${m}m${sec}`;
  return sec;
}

let lastNano = 0n;

/** strconv.FormatInt(time.Now().UnixNano(), 36), strictly increasing within this process. */
export function nanoStamp36(): string {
  let n = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
  if (n <= lastNano) n = lastNano + 1n;
  lastNano = n;
  return n.toString(36);
}

/** strconv.ParseInt(s, 36, 64); null on a syntax or range error. */
export function parseInt36(s: string): bigint | null {
  const m = /^([+-]?)([0-9a-zA-Z]+)$/.exec(s);
  if (m === null) return null;
  let v = 0n;
  for (const c of m[2]!.toLowerCase()) v = v * 36n + BigInt(parseInt(c, 36));
  if (m[1] === '-') v = -v;
  if (v > 0x7fffffffffffffffn || v < -0x8000000000000000n) return null;
  return v;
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
    names = (await fsp.readdir(p)).sort(byteCompare);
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
