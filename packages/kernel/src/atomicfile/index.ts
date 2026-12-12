// atomicfile — the one crash-safe "replace this file" primitive every
// state writer uses (polyforge#286 dev.29 B2: a port of
// internal/common/atomicfile). Synchronous node:fs, the same sequence as
// Go: MkdirAll 0o755 of the parent, a temp `.<base>.<decimal uint32>.tmp`
// beside the target (os.CreateTemp's `*`, O_EXCL 0600), chmod, write,
// fsync, close, rename, then fsync of the parent directory. Every failure
// before the rename removes the temp. Errors carry Go's wording.
// writeAsync is the same sequence on fs/promises (capsule's async writers).

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { pathError, pathErrorText } from '../../../pf-core/src/gostd/oserr.ts';
import { base, dir } from '../../../pf-core/src/gostd/filepath.ts';
import {
  closeQuiet,
  createTemp,
  createTempAsync,
  mkdirAll,
  mkdirAllAsync,
  removeQuiet,
  removeQuietAsync,
  rename,
  renameAsync,
  writeAll,
  writeAllAsync,
} from '../../../pf-core/src/gostd/fs.ts';
import { fsPath } from '../../../pf-core/src/gostd/text.ts';

/**
 * ErrDirSync marks a post-rename failure: the file was replaced but the
 * parent-directory fsync could not confirm the rename is durable. The
 * message is Go's `fmt.Errorf("%w: …", ErrDirSync)` text; `instanceof
 * ErrDirSync` is Go's `errors.Is(err, atomicfile.ErrDirSync)`.
 */
export class ErrDirSync extends Error {
  static readonly text = 'atomicfile: rename committed but directory fsync failed';
  constructor(detail?: string) {
    super(detail === undefined ? ErrDirSync.text : `${ErrDirSync.text}: ${detail}`);
    this.name = 'ErrDirSync';
  }
}

/**
 * write lands data at path: the parent directory is created (0o755), data
 * is written to a uniquely named temp file in that directory, fsynced,
 * chmodded to perm, renamed over path, and the parent directory is then
 * fsynced. A directory-fsync failure throws ErrDirSync: the file may
 * already be replaced, the on-disk state is uncertain, not unchanged.
 */
export function write(path: string, data: Uint8Array, perm: number): void {
  writeHooked(path, data, perm);
}

/**
 * writeHooked is write with two optional hooks around the rename:
 * beforeRename runs after the temp file is fsynced and closed but before
 * the rename; afterRename runs immediately after a successful rename
 * (before the directory fsync). They exist for the config writer's
 * deterministic crashpoints (PF_CRASH_AT); the sequence is unchanged.
 */
export function writeHooked(path: string, data: Uint8Array, perm: number, beforeRename?: () => void, afterRename?: () => void): void {
  const parent = dir(path);
  mkdirAll(parent, 0o755);
  const { fd, name: tmp } = createTemp(parent, '.' + base(path) + '.*.tmp');
  const fail = (err: unknown): unknown => {
    closeQuiet(fd);
    removeQuiet(tmp);
    return err;
  };
  try {
    fs.fchmodSync(fd, perm);
  } catch (err) {
    throw fail(pathError('chmod', tmp, err));
  }
  try {
    writeAll(fd, tmp, data);
  } catch (err) {
    throw fail(err);
  }
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    throw fail(pathError('sync', tmp, err));
  }
  try {
    fs.closeSync(fd);
  } catch (err) {
    removeQuiet(tmp);
    throw pathError('close', tmp, err);
  }
  beforeRename?.();
  try {
    rename(tmp, path);
  } catch (err) {
    removeQuiet(tmp);
    throw err;
  }
  afterRename?.();
  let dfd: number;
  try {
    dfd = fs.openSync(fsPath(parent), fs.constants.O_RDONLY);
  } catch (err) {
    throw new ErrDirSync(`open dir: ${pathErrorText('open', parent, err)}`);
  }
  try {
    fs.fsyncSync(dfd);
  } catch (err) {
    throw new ErrDirSync(pathErrorText('sync', parent, err));
  } finally {
    closeQuiet(dfd);
  }
}

/**
 * writeAsync is writeHooked on fs/promises, for the station's async
 * writers (no synchronous fs on its event loop): the same steps in the same
 * order, the same temp name, the same errors and ErrDirSync. The hooks may
 * be async; each is awaited where writeHooked calls its own.
 */
export async function writeAsync(
  path: string,
  data: Uint8Array,
  perm: number,
  beforeRename?: () => void | Promise<void>,
  afterRename?: () => void | Promise<void>,
): Promise<void> {
  const parent = dir(path);
  await mkdirAllAsync(parent, 0o755);
  const { fh, name: tmp } = await createTempAsync(parent, '.' + base(path) + '.*.tmp');
  const fail = async (err: unknown): Promise<unknown> => {
    await fh.close().catch(() => {});
    await removeQuietAsync(tmp);
    return err;
  };
  try {
    await fh.chmod(perm);
  } catch (err) {
    throw await fail(pathError('chmod', tmp, err));
  }
  try {
    await writeAllAsync(fh, tmp, data);
  } catch (err) {
    throw await fail(err);
  }
  try {
    await fh.sync();
  } catch (err) {
    throw await fail(pathError('sync', tmp, err));
  }
  try {
    await fh.close();
  } catch (err) {
    await removeQuietAsync(tmp);
    throw pathError('close', tmp, err);
  }
  await beforeRename?.();
  try {
    await renameAsync(tmp, path);
  } catch (err) {
    await removeQuietAsync(tmp);
    throw err;
  }
  await afterRename?.();
  let dh: fsp.FileHandle;
  try {
    dh = await fsp.open(fsPath(parent), fs.constants.O_RDONLY);
  } catch (err) {
    throw new ErrDirSync(`open dir: ${pathErrorText('open', parent, err)}`);
  }
  try {
    await dh.sync();
  } catch (err) {
    throw new ErrDirSync(pathErrorText('sync', parent, err));
  } finally {
    await dh.close().catch(() => {});
  }
}

/**
 * readMode answers path's permission bits, or undefined when the file does
 * not exist or cannot be stat'ed (Go's `(mode, ok)`: ok=false is
 * undefined). Callers that must preserve an existing file's mode use it
 * before writeHooked: `readMode(p) ?? 0o600`.
 */
export function readMode(path: string): number | undefined {
  try {
    return fs.statSync(fsPath(path)).mode & 0o777;
  } catch {
    return undefined;
  }
}
