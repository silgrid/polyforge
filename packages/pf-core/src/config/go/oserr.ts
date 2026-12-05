// oserr.ts — Go's *fs.PathError wording for a Node fs error (polyforge#286
// dev.29 B2). Go prints `<op> <path>: <strerror>` (os.ReadFile/os.ReadDir
// "open", os.Stat "stat", os.Lstat "lstat", os.Mkdir "mkdir", os.Remove
// "remove", …) and `<op> <old> <new>: <strerror>` for a *LinkError (rename);
// a refusal text that embeds `%v` of such an error must carry the same words.

import { errorText } from '../../errors/index.ts';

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
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
}

/** os.IsNotExist. */
export function isNotExist(err: unknown): boolean {
  return errnoCode(err) === 'ENOENT';
}

/** The strerror text of err (Node's own message when the code is not mapped). */
export function strerror(err: unknown): string {
  const code = errnoCode(err);
  const text = STRERROR[code];
  if (text !== undefined) return text;
  return errorText(err);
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
  constructor(message: string, code: string) {
    super(message);
    this.name = 'GoOSError';
    this.code = code;
  }
}

/** Wrap a Node fs error as Go's *fs.PathError. */
export function pathError(op: string, path: string, err: unknown): GoOSError {
  return new GoOSError(pathErrorText(op, path, err), errnoCode(err));
}

/**
 * os.ReadFile's error: it opens then reads, so a directory (EISDIR, which
 * Node reports from the read) is `read <path>: is a directory`, anything
 * else from the open `open <path>: …`.
 */
export function readFileError(path: string, err: unknown): GoOSError {
  return pathError(errnoCode(err) === 'EISDIR' ? 'read' : 'open', path, err);
}
