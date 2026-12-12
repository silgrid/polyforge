import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, type FileHandle } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { authorizedCwd } from '../../../apps/workstation/service/config.ts';
import { HttpError } from '../../../apps/workstation/service/http.ts';

export const maxUploadBytes = 10 * 1024 * 1024;

const attachmentsName = '.polyforge-attachments';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const maxNameBytes = 255 - 37; // Leave room for the UUID and hyphen.

function changed(): HttpError {
  return new HttpError(409, 'Upload path changed or is not a regular attachment path.');
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function checkEntry(path: string, file: FileHandle, initial?: BigIntStats): Promise<void> {
  const opened = await file.stat({ bigint: true });
  if ((initial && !sameEntry(initial, opened)) || await realpath(path) !== path ||
      !sameEntry(await lstat(path, { bigint: true }), opened)) throw changed();
}

function child(dir: FileHandle, name: string): string {
  // Linux procfs resolves the held directory inode even if its name changes.
  return `/proc/self/fd/${dir.fd}/${name}`;
}

async function openCwd(workspace: string, cwd: string): Promise<FileHandle> {
  let dir = await open(workspace, directoryFlags);
  try {
    for (const segment of relative(workspace, cwd).split(sep)) {
      if (!segment) continue;
      const parent = dir;
      dir = await open(child(parent, segment), directoryFlags);
      await parent.close();
    }
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

export async function storeUpload(workspace: string, cwd: string, name: string, body: Buffer, authorize?: () => void): Promise<string> {
  if (body.length > maxUploadBytes) throw new HttpError(413, 'Attachment exceeds 10 MiB.');
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      Buffer.byteLength(name, 'utf8') > maxNameBytes || /[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new HttpError(400, 'Invalid attachment filename.');
  }
  // Keep the returned path usable as an unquoted @ reference.
  const suffix = name.replace(/[^\p{L}\p{M}\p{N}._-]/gu, '_');
  if (!cwd || authorizedCwd(workspace, cwd) !== cwd) {
    throw new HttpError(403, 'Working directory must resolve inside the workstation workspace.');
  }
  if (process.platform !== 'linux') throw new HttpError(503, 'Attachment storage requires Linux procfs.');

  try {
    const initial = await lstat(cwd, { bigint: true });
    await using dir = await openCwd(workspace, cwd);
    await checkEntry(cwd, dir, initial);
    const attachmentsPath = join(cwd, attachmentsName);
    const pinnedAttachmentsPath = child(dir, attachmentsName);
    authorize?.();
    try { await mkdir(pinnedAttachmentsPath, { mode: 0o700 }); }
    catch (error) { if (code(error) !== 'EEXIST') throw error; }
    await using attachments = await open(pinnedAttachmentsPath, directoryFlags);

    async function checkDirectories() {
      await checkEntry(cwd, dir);
      await checkEntry(attachmentsPath, attachments);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      await checkDirectories();
      const leaf = `${randomUUID()}-${suffix}`;
      let opened: FileHandle;
      authorize?.();
      try { opened = await open(child(attachments, leaf), fileFlags, 0o600); }
      catch (error) {
        if (code(error) === 'EEXIST') continue;
        throw error;
      }
      await using file = opened;
      const path = join(attachmentsPath, leaf);
      await checkDirectories();
      await checkEntry(path, file);
      // The checks detect visible renames. The open handles still refer to the same
      // inodes if the directories are moved between a check and the write.
      authorize?.();
      await file.writeFile(body);
      await checkDirectories();
      await checkEntry(path, file);
      // On failure, leave any created inode alone. A pathname unlink could remove a replacement.
      return `${attachmentsName}/${leaf}`;
    }
    throw new HttpError(409, 'Could not allocate a unique attachment path.');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code(error) ?? '')) throw changed();
    throw new HttpError(500, 'Could not store attachment.');
  }
}
