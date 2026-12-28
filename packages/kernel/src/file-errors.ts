import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathBytes } from './text.ts';
import { getSystemErrorMessage } from 'node:util';
import { errorText } from './errors/index.ts';

// These refusal texts differ from libuv's descriptions.
const wording: Record<string, string> = {
  EEXIST: 'file exists', ENOTDIR: 'not a directory', EISDIR: 'is a directory',
  EIO: 'input/output error', EBUSY: 'device or resource busy', EXDEV: 'invalid cross-device link',
  ELOOP: 'too many levels of symbolic links', ENAMETOOLONG: 'file name too long',
  ENOMEM: 'cannot allocate memory', ENOSPC: 'no space left on device',
  EAGAIN: 'resource temporarily unavailable', ENFILE: 'too many open files in system',
  ENXIO: 'no such device or address', EOVERFLOW: 'value too large for defined data type',
};

export function ensureParent(parent: string): void {
  try {
    mkdirSync(pathBytes(parent), { recursive: true, mode: 0o755 });
  } catch (err) {
    let at = parent;
    while (codeOf(err) === 'ENOTDIR' && !existsSync(pathBytes(at)) && dirname(at) !== at) at = dirname(at);
    throw fileError('mkdir', at, codeOf(err) === 'EEXIST' ? { code: 'ENOTDIR' } : err);
  }
}

export function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** What went wrong, without the system call and the path node's message carries. */
export function fileErrorText(cause: unknown): string {
  const errno = (cause as NodeJS.ErrnoException | null)?.errno;
  return wording[codeOf(cause) ?? ''] ?? (errno && errno < 0 ? getSystemErrorMessage(errno) : errorText(cause));
}

export function fileError(op: string, path: string, cause: unknown): Error {
  const shown = op === 'rename' && codeOf(cause) === 'EISDIR' ? { code: 'EEXIST' } : cause;
  return Object.assign(new Error(`${op} ${path}: ${fileErrorText(shown)}`, { cause }), { code: codeOf(shown) });
}
