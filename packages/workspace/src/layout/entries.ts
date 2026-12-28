import * as fs from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { byteText, codeOf, fileError as layoutError } from '@polyforge/kernel';

export { codeOf, layoutError };

// Directory names and the unmanaged part of notes may contain non-UTF-8 bytes.
export function diskBytes(text: string): Buffer {
  if (text.isWellFormed()) return Buffer.from(text);
  return Buffer.concat(text.split(/([\udc80-\udcff])/u).map((part, i) =>
    i % 2 ? Buffer.from([part.charCodeAt(0) & 255]) : Buffer.from(part)));
}

export const missing = (e: unknown) => codeOf(e) === 'ENOENT';

export function layoutEntries(path: string) {
  try {
    return fs.readdirSync(diskBytes(path), { encoding: 'buffer', withFileTypes: true })
      .sort((a, b) => Buffer.compare(a.name, b.name))
      .map(dirent => ({ dirent, name: byteText(dirent.name), raw: dirent.name }));
  } catch (err) {
    throw layoutError('open', path, err);
  }
}

export function layoutContents(path: string): Buffer {
  try { return fs.readFileSync(diskBytes(path)); }
  catch (err) { throw layoutError(codeOf(err) === 'EISDIR' ? 'read' : 'open', path, err); }
}

export function notesTarget(path: string): string {
  try {
    const real = byteText(fs.realpathSync.native(diskBytes(path), { encoding: 'buffer' }));
    return isAbsolute(path) ? real : relative(resolve('.'), real) || '.';
  } catch (err) {
    const link = byteText(fs.readlinkSync(diskBytes(path), { encoding: 'buffer' }));
    let target = isAbsolute(link) ? link : join(dirname(path), link);
    while (missing(err) && dirname(target) !== target && !fs.existsSync(diskBytes(dirname(target)))) target = dirname(target);
    const detail = codeOf(err) === 'ELOOP' ? 'EvalSymlinks: too many links' : layoutError('lstat', target, err).message;
    throw Object.assign(new Error(`${path} is a symlink that does not resolve: ${detail}`, { cause: err }), { code: codeOf(err) });
  }
}
