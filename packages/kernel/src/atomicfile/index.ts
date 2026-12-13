import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { basename, dirname, normalize } from 'node:path';
import { codeOf, ensureParent, fileError } from '../file-errors.ts';
import { pathBytes } from '../text.ts';

// After rename the file is already replaced, even if durability is uncertain.
export class ErrDirSync extends Error {
  static readonly text = 'atomicfile: rename committed but directory fsync failed';
  constructor(detail?: string) {
    super(detail === undefined ? ErrDirSync.text : `${ErrDirSync.text}: ${detail}`);
    this.name = 'ErrDirSync';
  }
}

function* tempNames(parent: string, path: string) {
  const prefix = `${parent === '/' ? '' : parent}/.${basename(path)}.`;
  for (let i = 0; i < 10_000; i++) yield `${prefix}${randomInt(2 ** 32)}.tmp`;
  throw Object.assign(new Error(`createtemp ${prefix}*.tmp: file already exists`), { code: 'EEXIST' });
}

export function write(path: string, data: Uint8Array, perm: number): void {
  writeHooked(path, data, perm);
}

export function writeHooked(path: string, data: Uint8Array, perm: number, beforeRename?: () => void, afterRename?: () => void): void {
  const parent = normalize(dirname(path));
  ensureParent(parent);
  for (const tmp of tempNames(parent, path)) {
    const name = pathBytes(tmp);
    let fd: number;
    try {
      fd = fs.openSync(name, 'wx+', 0o600);
    } catch (err) {
      if (codeOf(err) === 'EEXIST') continue;
      throw fileError('open', tmp, err);
    }
    let op = 'chmod';
    try {
      fs.fchmodSync(fd, perm);
      op = 'write';
      fs.writeFileSync(fd, data);
      op = 'sync';
      fs.fsyncSync(fd);
      op = 'close';
      fs.closeSync(fd);
    } catch (err) {
      if (op !== 'close') try { fs.closeSync(fd); } catch { /* preserve the write failure */ }
      try { fs.unlinkSync(name); } catch { /* best effort */ }
      throw fileError(op, tmp, err);
    }
    beforeRename?.();
    try {
      fs.renameSync(name, pathBytes(path));
    } catch (err) {
      try { fs.unlinkSync(name); } catch { /* preserve the rename failure */ }
      throw fileError('rename', `${tmp} ${path}`, err);
    }
    afterRename?.();
    break;
  }
  let dir: number | undefined;
  try {
    dir = fs.openSync(pathBytes(parent), 'r');
    fs.fsyncSync(dir);
  } catch (err) {
    throw new ErrDirSync(dir === undefined ? `open dir: ${fileError('open', parent, err).message}` : fileError('sync', parent, err).message);
  } finally {
    if (dir !== undefined) try { fs.closeSync(dir); } catch { /* already synced */ }
  }
}

// Station writers must not block the event loop, including on cleanup.
export async function writeAsync(
  path: string,
  data: Uint8Array,
  perm: number,
  beforeRename?: () => void | Promise<void>,
  afterRename?: () => void | Promise<void>,
): Promise<void> {
  const parent = normalize(dirname(path));
  try {
    await fsp.mkdir(pathBytes(parent), { recursive: true, mode: 0o755 });
  } catch (err) {
    let at = parent;
    while (codeOf(err) === 'ENOTDIR' && dirname(at) !== at && !await fsp.stat(pathBytes(at)).catch(() => null)) at = dirname(at);
    throw fileError('mkdir', at, codeOf(err) === 'EEXIST' ? { code: 'ENOTDIR' } : err);
  }
  for (const tmp of tempNames(parent, path)) {
    const name = pathBytes(tmp);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(name, 'wx+', 0o600);
    } catch (err) {
      if (codeOf(err) === 'EEXIST') continue;
      throw fileError('open', tmp, err);
    }
    let op = 'chmod';
    try {
      await handle.chmod(perm);
      op = 'write';
      await handle.writeFile(data);
      op = 'sync';
      await handle.sync();
      op = 'close';
      await handle.close();
    } catch (err) {
      if (op !== 'close') await handle.close().catch(() => {});
      await fsp.unlink(name).catch(() => {});
      throw fileError(op, tmp, err);
    }
    await beforeRename?.();
    try {
      await fsp.rename(name, pathBytes(path));
    } catch (err) {
      await fsp.unlink(name).catch(() => {});
      throw fileError('rename', `${tmp} ${path}`, err);
    }
    await afterRename?.();
    break;
  }
  let dir: fsp.FileHandle | undefined;
  try {
    dir = await fsp.open(pathBytes(parent), 'r');
    await dir.sync();
  } catch (err) {
    throw new ErrDirSync(dir === undefined ? `open dir: ${fileError('open', parent, err).message}` : fileError('sync', parent, err).message);
  } finally {
    await dir?.close().catch(() => {});
  }
}

export function readMode(path: string): number | undefined {
  try {
    return fs.statSync(pathBytes(path)).mode & 0o777;
  } catch {
    return undefined;
  }
}
