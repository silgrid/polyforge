// oserr.ts — Go's os error wording for a Node error (polyforge#286 dev.29
// B2; one table since dev.30 GOSTD). Go prints `<op> <path>: <strerror>`
// for a *fs.PathError (os.ReadFile/os.ReadDir "open", os.Stat "stat",
// os.Lstat "lstat", os.Mkdir "mkdir", os.Remove "remove", …) and
// `<op> <old> <new>: <strerror>` for a *os.LinkError (rename); a refusal
// text that embeds `%v` of such an error must carry the same words.

import { errorText } from '../errors/index.ts';

/** glibc strerror texts Go's syscall.Errno.Error() answers on linux, by Node's error code. */
const STRERROR: Readonly<Record<string, string>> = {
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
  EXDEV: 'invalid cross-device link',
  ENODEV: 'no such device',
  ENOTDIR: 'not a directory',
  EISDIR: 'is a directory',
  EINVAL: 'invalid argument',
  ENFILE: 'too many open files in system',
  EMFILE: 'too many open files',
  EFBIG: 'file too large',
  ENOSPC: 'no space left on device',
  EPIPE: 'broken pipe',
  EROFS: 'read-only file system',
  ENAMETOOLONG: 'file name too long',
  ENOTEMPTY: 'directory not empty',
  ELOOP: 'too many levels of symbolic links',
  EOVERFLOW: 'value too large for defined data type',
  ENOTSOCK: 'socket operation on non-socket',
  EPROTOTYPE: 'protocol wrong type for socket',
  ECONNRESET: 'connection reset by peer',
  ETIMEDOUT: 'connection timed out',
  ECONNREFUSED: 'connection refused',
  EDQUOT: 'disk quota exceeded',
};

/** Go's syscall.Errno text for a Node error code; undefined when the table has none. */
export function errnoText(code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(STRERROR, code) ? STRERROR[code] : undefined;
}

/** The errno code of a Node fs error ("" when it carries none). */
export function errnoCode(err: unknown): string {
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
}

/** os.IsNotExist over a Node or Go-worded error. */
export function isNotExist(err: unknown): boolean {
  return errnoCode(err) === 'ENOENT';
}

/** The strerror text of err (the error's own message when its code is not in the table or it has none). */
export function strerror(err: unknown): string {
  return errnoText(errnoCode(err)) ?? errorText(err);
}

/** A Go *fs.PathError text: `<op> <path>: <strerror>`. */
export function pathErrorText(op: string, path: string, err: unknown): string {
  return `${op} ${path}: ${strerror(err)}`;
}

/** A Go *os.LinkError text: `<op> <old> <new>: <strerror>`. */
export function linkErrorText(op: string, oldPath: string, newPath: string, err: unknown): string {
  return `${op} ${oldPath} ${newPath}: ${strerror(err)}`;
}

/** An Error whose message is Go's wording, keeping the errno code for os.IsNotExist-style checks. */
export class GoOSError extends Error {
  readonly code: string;
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GoOSError';
    this.code = code;
  }
}

/** Wrap a Node fs error as Go's *fs.PathError (the Node error kept as the cause). */
export function pathError(op: string, path: string, err: unknown): GoOSError {
  return new GoOSError(pathErrorText(op, path, err), errnoCode(err), { cause: err });
}

/** Wrap a Node fs error as Go's *os.LinkError (the Node error kept as the cause). */
export function linkError(op: string, oldPath: string, newPath: string, err: unknown): GoOSError {
  return new GoOSError(linkErrorText(op, oldPath, newPath, err), errnoCode(err), { cause: err });
}

/**
 * A Node fs failure as Go's *fs.PathError, the op the one the failing call
 * names: Node's syscall when it is read, stat or lstat (os.ReadFile fails in
 * its read for a directory, a Stat in its stat), else op. An error without an
 * errno code is answered as it is.
 */
export function fsError(op: string, path: string, err: unknown): Error {
  if (errnoCode(err) === '') return err instanceof Error ? err : new Error(String(err));
  const sys = (err as { syscall?: unknown }).syscall;
  return pathError(sys === 'read' || sys === 'stat' || sys === 'lstat' ? sys : op, path, err);
}

/**
 * os.ReadFile's error: it opens then reads, so a failed read (a directory:
 * EISDIR, which Node reports from the read) is `read <path>: …`, anything
 * else the open's `open <path>: …`.
 */
export function readFileError(path: string, err: unknown): GoOSError {
  const read = errnoCode(err) === 'EISDIR' || (err as { syscall?: unknown } | null)?.syscall === 'read';
  return pathError(read ? 'read' : 'open', path, err);
}
