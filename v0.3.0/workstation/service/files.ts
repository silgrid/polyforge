import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import type { ImageAttachment } from './adapters/types.ts';
import { authorizedCwd } from './config.ts';
import { HttpError } from './http.ts';
import { matchesMime } from './images.ts';

const maxEntries = 200;
const maxScannedEntries = 1_000;
const maxPreviewBytes = 256 * 1024;
const maxImageBytes = 5 * 1024 * 1024;
const maxPathBytes = 4_096;
const maxPathDepth = 64;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux O_PATH is not exposed by Node. It pins an inode without opening it for I/O.
const pathFlags = 0o10000000 | constants.O_NOFOLLOW;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const imageTypes = new Map<string, ImageAttachment['mimeType']>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);

type Route = 'files' | 'file-preview' | 'file-image';
type Entry = { name: string; path: string; kind: 'directory' | 'file' };

function validName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255 &&
    !/^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
}

function requestPath(query: string, file: boolean): string {
  let value: string | undefined;
  try {
    // Decode form values once and reject malformed escapes and UTF-8.
    for (const field of query.slice(1).split('&')) {
      const [key, ...parts] = field.replaceAll('+', ' ').split('=');
      if (decodeURIComponent(key) !== 'path') continue;
      if (value !== undefined) throw new Error('duplicate path');
      value = decodeURIComponent(parts.join('='));
    }
  } catch {
    throw new HttpError(400, 'Expected one valid file path.');
  }
  const path = value ?? '';
  if (!file && !path) return '';
  const segments = path.split('/');
  if (Buffer.byteLength(path) > maxPathBytes || segments.length > maxPathDepth || !segments.every(validName)) {
    throw new HttpError(400, 'Expected a path relative to the session directory.');
  }
  return path;
}

function fdPath(file: FileHandle): string {
  return `/proc/self/fd/${file.fd}`;
}

async function openDirectory(root: string, segments: string[]): Promise<FileHandle> {
  let current = await open(root, directoryFlags);
  try {
    for (const name of segments) {
      const parent = current;
      current = await open(`${fdPath(parent)}/${name}`, directoryFlags);
      await parent.close();
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

async function checkEntry(handle: FileHandle, path: string): Promise<void> {
  const opened = await handle.stat({ bigint: true });
  const named = await lstat(path, { bigint: true });
  if (opened.dev !== named.dev || opened.ino !== named.ino || await realpath(path) !== path) {
    throw new HttpError(409, 'Session file path changed.');
  }
}

async function listDirectory(directory: FileHandle, path: string, depth: number) {
  const entries: Entry[] = [];
  let truncated = false;
  let scanned = 0;
  // Node accepts raw directory names even though @types/node omits this option for opendir.
  await using reader = await opendir(fdPath(directory), { encoding: 'buffer' as BufferEncoding });
  for (let entry; (entry = await reader.read());) {
    if (++scanned > maxScannedEntries) {
      truncated = true;
      break;
    }
    const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : undefined;
    if (!kind || !Buffer.isBuffer(entry.name)) continue;
    let name: string;
    try { name = utf8.decode(entry.name); }
    catch { continue; }
    const childPath = path ? `${path}/${name}` : name;
    if (!validName(name) || Buffer.byteLength(childPath) > maxPathBytes) continue;
    if (depth === maxPathDepth || entries.length === maxEntries) {
      truncated = true;
      break;
    }
    entries.push({ name, path: childPath, kind });
  }
  entries.sort((a, b) => a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) :
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { path, entries, truncated };
}

function notFound(): HttpError {
  return new HttpError(404, 'Session file or directory not found.');
}

async function readBytes(file: FileHandle, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(buffer, read, length - read, read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

async function readFile(directory: FileHandle, leaf: string, location: string, path: string, image: boolean) {
  await using pinned = await open(`${fdPath(directory)}/${leaf}`, pathFlags);
  if (!(await pinned.stat()).isFile()) throw notFound();
  await checkEntry(pinned, location);
  await using file = await open(fdPath(pinned), constants.O_RDONLY);
  const { size } = await file.stat();
  if (image) {
    const mime = imageTypes.get(extname(leaf).toLowerCase());
    if (!mime) throw new HttpError(415, 'Image preview requires a PNG, JPEG, GIF or WebP file.', { size });
    if (size > maxImageBytes) throw new HttpError(413, 'Image preview is limited to 5 MiB.', { size });
    const bytes = await readBytes(file, size);
    await checkEntry(pinned, location);
    if (!matchesMime(bytes, mime)) throw new HttpError(415, 'Image content does not match its file extension.', { size });
    return { path, mime, data: bytes.toString('base64'), size };
  }
  const bytes = await readBytes(file, maxPreviewBytes + 1);
  await checkEntry(pinned, location);
  const truncated = bytes.length > maxPreviewBytes;
  let text: string;
  try {
    // With a byte cap, omit a final partial code point without inserting U+FFFD.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(0, maxPreviewBytes), { stream: truncated });
  } catch {
    throw new HttpError(415, 'Preview requires UTF-8 text.', { size });
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) throw new HttpError(415, 'Preview requires UTF-8 text.', { size });
  return { path, text, truncated, size };
}

export async function readSessionFiles(workspace: string, cwd: string, query: string, route: Route) {
  const path = requestPath(query, route !== 'files');
  if (authorizedCwd(workspace, cwd) !== cwd) {
    throw new HttpError(403, 'Session working directory is no longer authorized.');
  }
  if (process.platform !== 'linux') throw new HttpError(503, 'Session file reads require Linux procfs.');

  const segments = path ? path.split('/') : [];
  const leaf = route !== 'files' ? segments.pop()! : undefined;
  try {
    // Walk from the canonical workspace, as for uploads. Child lookups use held
    // directories and each open refuses symlinks, including intermediate ones.
    await using root = await openDirectory(workspace, relative(workspace, cwd).split(sep).filter(Boolean));
    await checkEntry(root, cwd);
    await using nested = segments.length ? await openDirectory(`${fdPath(root)}/.`, segments) : undefined;
    const directory = nested ?? root;
    const location = join(cwd, ...segments);
    if (nested) await checkEntry(nested, location);
    const result = leaf ? await readFile(directory, leaf, join(location, leaf), path, route === 'file-image') :
      await listDirectory(directory, path, segments.length);
    await checkEntry(directory, location);
    if (nested) await checkEntry(root, cwd);
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw notFound();
    if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Cannot access session file path.');
    throw new HttpError(500, 'Could not read session files.');
  }
}
