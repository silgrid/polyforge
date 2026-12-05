// gostd oserr: the one strerror table (the union of dev.29's seven copies),
// checked against what Go's syscall.Errno.Error() answers on linux, and the
// op a wrapped Node fs error names.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errnoText, fsError, GoOSError, isNotExist, pathError, readFile, readFileError, strerror } from '../src/gostd/index.ts';

// syscall.Errno(n).Error() for each code, printed by go run (Go 1.26, linux/amd64)
const GO_ERRNO_TEXT: Record<string, string> = {
  EACCES: 'permission denied', EAGAIN: 'resource temporarily unavailable', EBADF: 'bad file descriptor', EBUSY: 'device or resource busy',
  ECONNREFUSED: 'connection refused', ECONNRESET: 'connection reset by peer', EDQUOT: 'disk quota exceeded', EEXIST: 'file exists',
  EFBIG: 'file too large', EINVAL: 'invalid argument', EIO: 'input/output error', EISDIR: 'is a directory',
  ELOOP: 'too many levels of symbolic links', EMFILE: 'too many open files', ENAMETOOLONG: 'file name too long',
  ENFILE: 'too many open files in system', ENODEV: 'no such device', ENOENT: 'no such file or directory', ENOMEM: 'cannot allocate memory',
  ENOSPC: 'no space left on device', ENOTDIR: 'not a directory', ENOTEMPTY: 'directory not empty', ENOTSOCK: 'socket operation on non-socket',
  ENXIO: 'no such device or address', EOVERFLOW: 'value too large for defined data type', EPERM: 'operation not permitted',
  EPIPE: 'broken pipe', EPROTOTYPE: 'protocol wrong type for socket', EROFS: 'read-only file system', ETIMEDOUT: 'connection timed out',
  EXDEV: 'invalid cross-device link',
};

test('oserr: every code of the union table answers Go’s text', { timeout: 10_000 }, () => {
  for (const [code, text] of Object.entries(GO_ERRNO_TEXT)) assert.equal(errnoText(code), text, code);
  assert.equal(errnoText('ETXTBSY'), undefined);
  assert.equal(errnoText('constructor'), undefined);
  assert.equal(errnoText(undefined), undefined);
});

test('oserr: strerror falls back on the error’s own message; isNotExist reads the code', { timeout: 10_000 }, () => {
  const odd = Object.assign(new Error('ETXTBSY: text file busy, open \'/x\''), { code: 'ETXTBSY' });
  assert.equal(strerror(odd), odd.message);
  assert.equal(strerror('plain'), 'plain');
  assert.equal(isNotExist(pathError('open', '/x', { code: 'ENOENT' })), true);
  assert.equal(isNotExist({ code: 'EACCES' }), false);
});

test('oserr: os.ReadFile names the read when the read failed, else the open', { timeout: 10_000 }, () => {
  assert.equal(readFileError('/d', { code: 'EISDIR', syscall: 'read' }).message, 'read /d: is a directory');
  assert.equal(readFileError('/f', { code: 'EIO', syscall: 'read' }).message, 'read /f: input/output error');
  assert.equal(readFileError('/f', { code: 'EACCES', syscall: 'open' }).message, 'open /f: permission denied');
  const dir = mkdtempSync(join(tmpdir(), 'pf-core-oserr-'));
  try {
    assert.throws(() => readFile(dir), { name: 'GoOSError', message: `read ${dir}: is a directory`, code: 'EISDIR' });
    assert.throws(() => readFile(join(dir, 'none')), { message: `open ${join(dir, 'none')}: no such file or directory`, code: 'ENOENT' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oserr: fsError takes Node’s read/stat/lstat syscall as the op, keeps an error without a code', { timeout: 10_000 }, () => {
  assert.equal(fsError('open', '/f', { code: 'EISDIR', syscall: 'read' }).message, 'read /f: is a directory');
  assert.equal(fsError('open', '/f', { code: 'ENOENT', syscall: 'stat' }).message, 'stat /f: no such file or directory');
  assert.equal(fsError('stat', '/f', { code: 'ENOENT', syscall: 'open' }).message, 'stat /f: no such file or directory');
  assert.ok(fsError('open', '/f', { code: 'ENOENT' }) instanceof GoOSError);
  const plain = new Error('boom');
  assert.equal(fsError('open', '/f', plain), plain);
});
