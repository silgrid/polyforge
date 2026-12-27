import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { PfError, failure } from '@polyforge/kernel';
import { authorizedCwd } from './access.ts';

export const maxUploadBytes = 10 * 1024 * 1024;

const attachmentsName = '.polyforge-attachments';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const maxNameBytes = 255 - 37; // Leave room for the UUID and hyphen.

function changed(): PfError {
  return failure(409, 'Upload path changed or is not a regular attachment path.');
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

// The working directory is resolved once up front (authorizedCwd: one realpath + contains, the file routes' own
// guard), and every entry below it is opened without following a link and without replacing what is there — the
// files routes' trust model, on any platform that has open(2) with O_NOFOLLOW and O_EXCL.
export async function storeUpload(workspace: string, cwd: string, name: string, body: Buffer, authorize?: () => void): Promise<string> {
  if (body.length > maxUploadBytes) throw failure(413, 'Attachment exceeds 10 MiB.');
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      Buffer.byteLength(name, 'utf8') > maxNameBytes || /[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) {
    throw failure(400, 'Invalid attachment filename.');
  }
  // Keep the returned path usable as an unquoted @ reference.
  const suffix = name.replace(/[^\p{L}\p{M}\p{N}._-]/gu, '_');
  if (!cwd || authorizedCwd(workspace, cwd) !== cwd) {
    throw failure(403, 'Working directory must resolve inside the workstation workspace.');
  }
  try {
    const attachmentsPath = join(cwd, attachmentsName);
    authorize?.();
    try { await mkdir(attachmentsPath, { mode: 0o700 }); }
    catch (error) { if (code(error) !== 'EEXIST') throw error; }
    await using attachments = await open(attachmentsPath, directoryFlags);
    // A session's directory may be a repository: git leaves the folder alone.
    await writeFile(join(attachmentsPath, '.gitignore'), '*\n', { flag: 'wx' }).catch(error => { if (code(error) !== 'EEXIST') throw error; });
    for (let attempt = 0; attempt < 3; attempt++) {
      const leaf = `${randomUUID()}-${suffix}`;
      let opened: FileHandle;
      authorize?.();
      try { opened = await open(join(attachmentsPath, leaf), fileFlags, 0o600); }
      catch (error) {
        if (code(error) === 'EEXIST') continue;
        throw error;
      }
      await using file = opened;
      // On failure, leave any created inode alone. A pathname unlink could remove a replacement.
      authorize?.();
      await file.writeFile(body);
      return `${attachmentsName}/${leaf}`;
    }
    throw failure(409, 'Could not allocate a unique attachment path.');
  } catch (error) {
    const reason = code(error);
    if (error instanceof PfError || !reason) throw error;
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(reason)) throw changed();
    throw failure(500, 'Could not store attachment.');
  }
}
