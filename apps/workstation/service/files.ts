import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ImageAttachment } from './adapters/types.ts';
import { authorizedCwd } from './config.ts';
import { HttpError } from './http.ts';
import { matchesMime } from './images.ts';
import type { RouteHandler } from './workspace-index.ts';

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


/**
 * Runs `use` on the held directory `segments` below the session's `cwd`. The walk starts at the canonical workspace,
 * as for uploads: child lookups use held directories and each open refuses symlinks, including intermediate ones.
 * `recheck` confirms the walked paths still name the held directories. Filesystem failures answer as HTTP errors.
 */
async function inSessionDirectory<T>(workspace: string, cwd: string, segments: string[],
  use: (directory: FileHandle, location: string, recheck: () => Promise<void>) => Promise<T>): Promise<T> {
  if (authorizedCwd(workspace, cwd) !== cwd) {
    throw new HttpError(403, 'Session working directory is no longer authorized.');
  }
  if (process.platform !== 'linux') throw new HttpError(503, 'Session file reads require Linux procfs.');
  try {
    await using root = await openDirectory(workspace, relative(workspace, cwd).split(sep).filter(Boolean));
    await checkEntry(root, cwd);
    await using nested = segments.length ? await openDirectory(`${fdPath(root)}/.`, segments) : undefined;
    const directory = nested ?? root;
    const location = join(cwd, ...segments);
    if (nested) await checkEntry(nested, location);
    return await use(directory, location, async () => {
      await checkEntry(directory, location);
      if (nested) await checkEntry(root, cwd);
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw notFound();
    if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Cannot access session file path.');
    throw new HttpError(500, 'Could not read session files.');
  }
}

export async function readSessionFiles(workspace: string, cwd: string, query: string, route: Route) {
  const path = requestPath(query, route !== 'files');
  const segments = path ? path.split('/') : [];
  const leaf = route !== 'files' ? segments.pop()! : undefined;
  return inSessionDirectory(workspace, cwd, segments, async (directory, location, recheck) => {
    const result = leaf ? await readFile(directory, leaf, join(location, leaf), path, route === 'file-image') :
      await listDirectory(directory, path, segments.length);
    await recheck();
    return result;
  });
}

export type SearchLimits = { matches: number; scanned: number };
const searchLimits: SearchLimits = { matches: 20, scanned: 200_000 };
/** Folders the search does not enter: a repository's object store and installed packages. */
const unsearched = new Set(['.git', 'node_modules']);

/** Whether `name` in the held `directory` is a regular file, opened as the file routes open one (never through a symlink). */
async function regularFile(directory: FileHandle, name: string): Promise<boolean> {
  try {
    await using pinned = await open(`${fdPath(directory)}/${name}`, pathFlags);
    return (await pinned.stat()).isFile();
  } catch {
    return false;
  }
}

/**
 * GET /api/sessions/<id>/file-search?path=: the regular files below the session's working directory whose path is
 * `path` or ends with `/` + `path` — a reply's file link whose path is not where it says. Breadth-first, each folder's
 * names in order, so shallower places come first. A one-name `path` matches files of that name; a longer one is looked
 * up below each folder named like its first segment as soon as the walk lists that folder, so a repository's path is
 * found however deep the repository lies. At most `limits.matches` results and `limits.scanned` entries read (a lookup
 * counts as one); `truncated` says a cap cut the list short. Folders are opened as the other file routes open them
 * (held, never through a symlink); one it cannot open is left out, and .git and node_modules are not entered.
 */
export async function searchSessionFiles(workspace: string, cwd: string, query: string, limits = searchLimits) {
  const path = requestPath(query, true);
  const [first, ...rest] = path.split('/');
  const leaf = rest.pop();
  return inSessionDirectory(workspace, cwd, [], async (root, _location, recheck) => {
    const matches: string[] = [];
    let scanned = 0;
    let truncated = false;
    const count = () => {
      truncated ||= ++scanned > limits.scanned;
      return !truncated;
    };
    const found = (match: string) => {
      if (matches.length === limits.matches) truncated = true;
      else matches.push(match);
    };
    const held = (segments: string[]) => segments.length ? openDirectory(`${fdPath(root)}/.`, segments) : undefined;
    const skipped = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
    };
    const queue: string[][] = [[]];
    for (let next = 0; next < queue.length && !truncated; next += 1) {
      const segments = queue[next];
      const entries: { name: string; directory: boolean }[] = [];
      try {
        await using nested = await held(segments);
        // Node accepts raw directory names even though @types/node omits this option for opendir.
        await using reader = await opendir(fdPath(nested ?? root), { encoding: 'buffer' as BufferEncoding });
        for (let entry; (entry = await reader.read());) {
          if (!count()) break;
          if (!entry.isDirectory() && !entry.isFile() || !Buffer.isBuffer(entry.name)) continue;
          let name: string;
          try { name = utf8.decode(entry.name); }
          catch { continue; }
          if (validName(name)) entries.push({ name, directory: entry.isDirectory() });
        }
      } catch (error) {
        skipped(error);
        continue;
      }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const { name, directory } of entries) {
        if (truncated) break;
        if (!directory) {
          if (leaf === undefined && name === first) found([...segments, name].join('/'));
          continue;
        }
        if (unsearched.has(name)) continue;
        if (segments.length + 2 <= maxPathDepth) queue.push([...segments, name]);
        if (leaf === undefined || name !== first || segments.length + 1 + rest.length + 1 > maxPathDepth || !count()) continue;
        try {
          await using parent = await held([...segments, name, ...rest]);
          if (parent && await regularFile(parent, leaf)) found([...segments, path].join('/'));
        } catch (error) {
          skipped(error);
        }
      }
    }
    await recheck();
    return { path, matches, truncated };
  });
}

const downloadChunkBytes = 256 * 1024;

/** RFC 6266 with the exact name in RFC 8187 UTF-8 (`filename*`); the quoted fallback keeps printable ASCII only. */
function contentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const exact = encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${exact}`;
}

/**
 * The one byte range a GET asks for (RFC 9110 §14): a span, 'unsatisfiable', or undefined for the whole file — also for
 * several ranges, a malformed one, an If-Range that names another version, and an empty file.
 */
function byteRange(req: IncomingMessage, size: number, etag: string, modified: string) {
  const header = req.headers.range;
  if (req.method !== 'GET' || header === undefined || size === 0) return;
  const ifRange = req.headers['if-range'];
  if (ifRange !== undefined && ifRange !== etag && ifRange !== modified) return;
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix ? { start: Math.max(0, size - suffix), end: size - 1 } : 'unsatisfiable' as const;
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : Infinity;
  if (last < start) return;
  return start < size ? { start, end: Math.min(last, size - 1) } : 'unsatisfiable' as const;
}

/**
 * The files panel's 「下载」: one regular file under the session's working directory, found as the previews find theirs
 * (a directory, a symlink, a special file or a path outside the directory is refused), streamed with its UTF-8 name,
 * length and validators; a GET may ask for one byte range (a resumed download). `verify` checks the host login before
 * the reply and before each chunk: a download ends with its login. A file that shrinks meanwhile cuts the reply off,
 * so it never ends as a short complete file.
 */
async function sendSessionFile(workspace: string, cwd: string, req: IncomingMessage, res: ServerResponse, url: URL,
  verify: () => void): Promise<void> {
  const path = requestPath(url.search, true);
  const segments = path.split('/');
  const leaf = segments.pop()!;
  await inSessionDirectory(workspace, cwd, segments, async (directory, location, recheck) => {
    const named = join(location, leaf);
    await using pinned = await open(`${fdPath(directory)}/${leaf}`, pathFlags);
    if (!(await pinned.stat()).isFile()) throw notFound();
    await checkEntry(pinned, named);
    await using file = await open(fdPath(pinned), constants.O_RDONLY);
    const { dev, ino, size: bytes, mtimeNs, mtimeMs } = await file.stat({ bigint: true });
    await checkEntry(pinned, named);
    await recheck();
    verify();
    const size = Number(bytes);
    const etag = `"${createHash('sha256').update(`${dev}:${ino}:${bytes}:${mtimeNs}`).digest('hex').slice(0, 32)}"`;
    const modified = new Date(Number(mtimeMs)).toUTCString();
    const range = byteRange(req, size, etag, modified);
    if (range === 'unsatisfiable') {
      res.setHeader('content-range', `bytes */${size}`);
      throw new HttpError(416, 'Requested range not satisfiable.');
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const length = end - start + 1;
    res.writeHead(range ? 206 : 200, {
      'content-type': 'application/octet-stream', 'content-length': String(length), 'content-disposition': contentDisposition(leaf),
      'accept-ranges': 'bytes', etag, 'last-modified': modified, ...(range && { 'content-range': `bytes ${start}-${end}/${size}` }),
    });
    if (req.method === 'HEAD' || length === 0) {
      res.end();
      return;
    }
    let sent = 0;
    await pipeline(file.createReadStream({ start, end, highWaterMark: downloadChunkBytes, autoClose: false }), async function* (chunks) {
      for await (const chunk of chunks as AsyncIterable<Buffer>) {
        verify();
        sent += chunk.length;
        yield chunk;
      }
      if (sent !== length) throw new HttpError(409, 'Session file changed during the download.');
    }, res);
  });
}

/** GET or HEAD /api/sessions/<id>/file-download?path=<relative path>: a session file's download (sendSessionFile). */
export function sessionFileDownload(workspace: string, session: (id: string) => { cwd: string } | undefined): RouteHandler {
  return async (req, res, url, { verify }) => {
    const match = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/file-download$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    const found = session(match[1]);
    if (!found) throw new HttpError(404, 'Session not found.');
    await sendSessionFile(workspace, found.cwd, req, res, url, verify);
    return true;
  };
}
