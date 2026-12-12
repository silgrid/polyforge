import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, lstat, link, mkdir, open, opendir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ImageAttachment } from '../../../apps/workstation/service/adapters/types.ts';
import { authorizedCwd } from '../../../apps/workstation/service/config.ts';
import { HttpError, json, readJson } from '../../../apps/workstation/service/http.ts';
import { matchesMime } from './images.ts';
import { matchWorkspace } from '../../contract/src/index.ts';
import type { RouteHandler } from '../../../apps/workstation/service/workspace-index.ts';

const maxEntries = 200;
const maxScannedEntries = 1_000;
const maxPreviewBytes = 256 * 1024;
/** The editor's cap: a file it edits came whole in one preview, and a save writes at most as much. */
const maxEditBytes = maxPreviewBytes;
const maxImageBytes = 5 * 1024 * 1024;
const maxPathBytes = 4_096;
const maxPathDepth = 64;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux O_PATH is not exposed by Node. It pins an inode without opening it for I/O.
const pathFlags = 0o10000000 | constants.O_NOFOLLOW;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textVersion = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const imageTypes = new Map<string, ImageAttachment['mimeType']>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);

type Route = 'files' | 'file-preview' | 'file-image';
type Entry = { name: string; path: string; kind: 'directory' | 'file' };

function validName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255 &&
    !/^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
}

/** The query's one `path` value, decoded once; malformed escapes and UTF-8 and a second `path` are refused. */
function queryPath(query: string): string {
  let value: string | undefined;
  try {
    for (const field of query.slice(1).split('&')) {
      const [key, ...parts] = field.replaceAll('+', ' ').split('=');
      if (decodeURIComponent(key) !== 'path') continue;
      if (value !== undefined) throw new Error('duplicate path');
      value = decodeURIComponent(parts.join('='));
    }
  } catch {
    throw new HttpError(400, 'Expected one valid file path.');
  }
  return value ?? '';
}

/** Whether `path` is a relative path the file routes take: within their lengths and depth, no empty, `.` or `..` name. */
export function relativeNames(path: string): boolean {
  const segments = path.split('/');
  return Buffer.byteLength(path) <= maxPathBytes && segments.length <= maxPathDepth && segments.every(validName);
}

function requestPath(query: string, file: boolean): string {
  const path = queryPath(query);
  if (!file && !path) return '';
  if (!relativeNames(path)) throw new HttpError(400, 'Expected a path relative to the session directory.');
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

/**
 * The panel's text: UTF-8 without control characters other than tab, LF and CR, or undefined. With `cut` (bytes cut at
 * a cap) a final partial code point is omitted without inserting U+FFFD.
 */
function textOf(bytes: Buffer, cut = false): string | undefined {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: cut }); }
  catch { return undefined; }
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text) ? undefined : text;
}

/**
 * Whether writeSessionText can put a new file in this one's place as it is: it has one name (a rename would leave
 * another name on the old text), this process may write it and its directory, and the new file can take its owner
 * and group (root, or a user who owns it and is in its group).
 */
async function replaceable(directory: FileHandle, pinned: FileHandle, stats: Stats): Promise<boolean> {
  if (stats.nlink !== 1) return false;
  const uid = process.getuid!();
  if (uid !== 0 && (stats.uid !== uid || ![process.getgid!(), ...process.getgroups!()].includes(stats.gid))) return false;
  try {
    await access(fdPath(pinned), constants.W_OK);
    await access(fdPath(directory), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readFile(directory: FileHandle, leaf: string, location: string, path: string, image: boolean, readOnly: boolean) {
  await using pinned = await open(`${fdPath(directory)}/${leaf}`, pathFlags);
  const stats = await pinned.stat();
  if (!stats.isFile()) throw notFound();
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
  const text = textOf(bytes.subarray(0, maxPreviewBytes), truncated);
  if (text === undefined) throw new HttpError(415, 'Preview requires UTF-8 text.', { size });
  if (truncated) return { path, text, truncated, size };
  // The whole file is in hand: the editor saves against this version (writeSessionText).
  return { path, text, truncated, size, version: textVersion(bytes),
    writable: !readOnly && await replaceable(directory, pinned, stats) };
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

/** `readOnly`: the session is history (its workspace was deleted), so a preview never offers to edit. */
export async function readSessionFiles(workspace: string, cwd: string, query: string, route: Route, readOnly = false) {
  const path = requestPath(query, route !== 'files');
  const segments = path ? path.split('/') : [];
  const leaf = route !== 'files' ? segments.pop()! : undefined;
  return inSessionDirectory(workspace, cwd, segments, async (directory, location, recheck) => {
    const result = leaf ? await readFile(directory, leaf, join(location, leaf), path, route === 'file-image', readOnly) :
      await listDirectory(directory, path, segments.length);
    await recheck();
    return result;
  });
}

/** The search's caps: matches listed, entries read, and (a workspace search's) the time it ends by (`Date.now()`). */
export type SearchLimits = { matches: number; scanned: number; deadline?: number };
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

/** A failure that leaves one folder or file out of a walk (it went away, or cannot be opened); any other is thrown. */
function skipped(error: unknown): void {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
}

/**
 * The files and folders of folder `segments` below the held `root`, by name: opened as the file routes open one (held,
 * never through a symlink), every entry read counted with `count` (false ends the read). Undefined when it cannot be
 * opened.
 */
async function folderEntries(root: FileHandle, segments: string[], count: () => boolean) {
  const entries: { name: string; directory: boolean }[] = [];
  try {
    await using nested = segments.length ? await openDirectory(`${fdPath(root)}/.`, segments) : undefined;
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
    return;
  }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** The index's caps: files listed and entries read. */
export type IndexLimits = { files: number; scanned: number };
const indexLimits: IndexLimits = { files: 5000, scanned: 200_000 };

/**
 * What git lists below `location` when it lies in a repository — the tracked files and the untracked ones no ignore rule
 * covers (`git ls-files --cached --others --exclude-standard`, as pi-web's file index) — as paths relative to it: the
 * files, every folder above one, and the folders git lists whole (an untracked repository inside, `dir/`). Undefined
 * outside a repository or when git cannot answer. Only a filter: the walk still reads every file through held folders.
 */
function gitListing(location: string): Promise<{ files: Set<string>; folders: Set<string>; whole: Set<string> } | undefined> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return new Promise(resolve => execFile('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: location, env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 << 20 },
    (error, stdout) => {
      if (error) return resolve(undefined);
      const listing = { files: new Set<string>(), folders: new Set<string>(), whole: new Set<string>() };
      for (const path of stdout.split('\0')) {
        if (!path) continue;
        const folder = path.endsWith('/');
        const names = (folder ? path.slice(0, -1) : path).split('/');
        for (let depth = 1; depth < names.length; depth++) listing.folders.add(names.slice(0, depth).join('/'));
        (folder ? listing.whole : listing.files).add(names.join('/'));
      }
      resolve(listing);
    }));
}

/**
 * GET /api/sessions/<id>/file-index: the regular files below the session's working directory, as paths relative to it,
 * for the composer's 「@」 menu (the page filters them). The same walk as the search's: breadth-first, each folder's
 * names in order, so shallower files come first; folders held and never entered through a symlink, .git and
 * node_modules left out. In a git repository only what git lists (gitListing): what .gitignore ignores is left out, and
 * a folder holding none of git's files is not entered. At most `limits.files` paths and `limits.scanned` entries read;
 * `truncated` says a cap cut the list short.
 */
export async function indexSessionFiles(workspace: string, cwd: string, query: string, limits = indexLimits) {
  if (query) throw new HttpError(400, 'The file index does not accept query parameters.');
  return inSessionDirectory(workspace, cwd, [], async (root, location, recheck) => {
    const git = await gitListing(location);
    const files: string[] = [];
    let scanned = 0;
    let truncated = false;
    const count = () => {
      truncated ||= ++scanned > limits.scanned;
      return !truncated;
    };
    // `all`: the folder is listed whole (no repository, or one git lists whole).
    const queue: { segments: string[]; all: boolean }[] = [{ segments: [], all: !git }];
    for (let next = 0; next < queue.length && !truncated; next += 1) {
      const { segments, all } = queue[next];
      for (const { name, directory } of await folderEntries(root, segments, count) ?? []) {
        const path = [...segments, name].join('/');
        if (directory) {
          const whole = all || git!.whole.has(path);
          if (!unsearched.has(name) && segments.length + 2 <= maxPathDepth && (whole || git!.folders.has(path))) {
            queue.push({ segments: [...segments, name], all: whole });
          }
        } else if (!all && !git!.files.has(path)) continue;
        else if (files.length === limits.files) {
          truncated = true;
          break;
        } else files.push(path);
      }
    }
    await recheck();
    return { files, truncated };
  });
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
      truncated ||= ++scanned > limits.scanned || (limits.deadline !== undefined && Date.now() > limits.deadline);
      return !truncated;
    };
    const found = (match: string) => {
      if (matches.length === limits.matches) truncated = true;
      else matches.push(match);
    };
    const held = (segments: string[]) => segments.length ? openDirectory(`${fdPath(root)}/.`, segments) : undefined;
    const queue: string[][] = [[]];
    for (let next = 0; next < queue.length && !truncated; next += 1) {
      const segments = queue[next];
      const entries = await folderEntries(root, segments, count);
      if (!entries) continue;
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

/** A registered workspace as the file routes read it: its place id (workspacePlaceId), name and folder. */
export type WorkspacePlace = { id: string; name: string; path: string };
/** A file found in a registered workspace: the workspace's place id, name and folder, and the path below that folder. */
export type WorkspaceMatch = { workspace: string; name: string; root: string; path: string };

/**
 * The file routes' id for a registered workspace's folder (FILELINK2): the files panel reads another workspace than
 * the session's directory through /api/sessions/<place id>/… (station.ts filePlace). Stable for the folder, and never
 * a session's id (those are UUIDs).
 */
export function workspacePlaceId(path: string): string {
  return `workspace-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`;
}

/** The whole workspace search's time (searchWorkspaces); each workspace keeps the session search's caps. */
const workspaceSearchMs = 5_000;

/**
 * GET /api/sessions/<id>/workspace-search?path=: where a reply's file link lies among the host's registered workspaces
 * once the session's own places missed it (FILELINK2, client file-link.ts resolveFileLink). An absolute `path` names
 * the workspace whose folder holds it, the innermost one, without reading the disk: the files panel's open checks the
 * file as the file routes do. A relative one is looked up by suffix as searchSessionFiles does, in each workspace in
 * turn but `skip` (the session's directory, searched already): the workspaces share the match cap and the time
 * (`ms`), each has the scan cap, and `truncated` says a cap cut the list short. A workspace the file routes cannot
 * read (gone, replaced by a symlink, outside the host root) is left out.
 */
export async function searchWorkspaces(workspace: string | ((cwd: string) => string), places: readonly WorkspacePlace[], query: string, skip?: string,
  limits: SearchLimits = searchLimits, ms = workspaceSearchMs) {
  const path = queryPath(query);
  const match = (place: WorkspacePlace, below: string): WorkspaceMatch => ({ workspace: place.id, name: place.name, root: place.path, path: below });
  if (path.startsWith('/')) {
    // As POSIX: `.` goes, `..` climbs one name and stays at the root.
    const names: string[] = [];
    for (const name of path.split('/')) {
      if (name === '..') names.pop();
      else if (name && name !== '.') names.push(name);
    }
    const absolute = `/${names.join('/')}`;
    const holder = places.find(place => place.path === matchWorkspace(places, absolute));
    if (!holder) return { path, matches: [], truncated: false };
    const below = absolute.slice(holder.path.length).replace(/^\//, '');
    if (below && !relativeNames(below)) throw new HttpError(400, 'Expected a file path.');
    return { path, matches: [match(holder, below)], truncated: false };
  }
  requestPath(query, true);
  const deadline = Date.now() + ms;
  const matches: WorkspaceMatch[] = [];
  let truncated = false;
  for (const place of places) {
    if (place.path === skip) continue;
    if (matches.length === limits.matches || Date.now() > deadline) {
      truncated = true;
      break;
    }
    let found: Awaited<ReturnType<typeof searchSessionFiles>>;
    try {
      found = await searchSessionFiles(typeof workspace === 'string' ? workspace : workspace(place.path), place.path, query, { ...limits, matches: limits.matches - matches.length, deadline });
    } catch (error) {
      if (error instanceof HttpError && error.status !== 500) continue;
      throw error;
    }
    matches.push(...found.matches.map(below => match(place, below)));
    truncated ||= found.truncated;
  }
  return { path, matches, truncated };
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
export function sessionFileDownload(workspace: string | ((cwd: string) => string), session: (id: string) => { cwd: string } | undefined): RouteHandler {
  return async (req, res, url, { verify }) => {
    const match = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/file-download$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    const found = session(match[1]);
    if (!found) throw new HttpError(404, 'Session not found.');
    await sendSessionFile(typeof workspace === 'string' ? workspace : workspace(found.cwd), found.cwd, req, res, url, verify);
    return true;
  };
}

function changedSince(): HttpError {
  return new HttpError(412, 'Session file changed since it was read.');
}

/**
 * The files panel's 「保存」: replaces one existing regular file under the session's working directory, found as the
 * previews find theirs, with `text`. The file must be what the editor had whole — UTF-8 text within maxEditBytes — and,
 * unless `match` is `*`, still have the version it read (412 otherwise; checked again just before the swap). The new
 * text goes to a new file beside it (mode, owner and group copied, synced) that is renamed over it, so a reader sees
 * the old text or the new, never a part; a file the host cannot replace as it is answers 403 (replaceable).
 */
async function writeSessionText(workspace: string, cwd: string, query: string, match: string, text: Buffer, verify: () => void) {
  const path = requestPath(query, true);
  const segments = path.split('/');
  const leaf = segments.pop()!;
  return inSessionDirectory(workspace, cwd, segments, async (directory, location, recheck) => {
    const named = join(location, leaf);
    await using pinned = await open(`${fdPath(directory)}/${leaf}`, pathFlags);
    const stats = await pinned.stat();
    if (!stats.isFile()) throw notFound();
    await checkEntry(pinned, named);
    await using file = await open(fdPath(pinned), constants.O_RDONLY);
    const unchanged = async () => {
      const bytes = await readBytes(file, maxEditBytes + 1);
      if (bytes.length > maxEditBytes) throw new HttpError(413, 'Editing is limited to 256 KiB.');
      if (textOf(bytes) === undefined) throw new HttpError(415, 'Editing requires UTF-8 text.');
      if (match !== '*' && textVersion(bytes) !== match) throw changedSince();
    };
    await unchanged();
    if (!await replaceable(directory, pinned, stats)) throw new HttpError(403, 'The workstation cannot replace this file as it is.');
    const temporary = `${fdPath(directory)}/.pf-edit-${randomUUID()}.tmp`;
    verify();
    const created = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await created.writeFile(text);
        await created.chown(stats.uid, stats.gid);
        // After chown, which clears set-user-ID and set-group-ID bits.
        await created.chmod(stats.mode & 0o7777);
        await created.sync();
      } finally {
        await created.close();
      }
      await checkEntry(pinned, named);
      await unchanged();
      await recheck();
      verify();
      await rename(temporary, `${fdPath(directory)}/${leaf}`);
    } catch (error) {
      // The name is this save's own (a random UUID): removing it cannot remove anyone else's file.
      await unlink(temporary).catch(() => undefined);
      // inSessionDirectory answers a vanished path (404) and a refused one (403); anything else failed the write.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (error instanceof HttpError || ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(code)) throw error;
      throw new HttpError(500, 'Could not write the session file.');
    }
    // The rename itself survives a crash once the directory is synced.
    await directory.sync().catch(() => undefined);
    return { path, version: textVersion(text), size: text.length };
  });
}

/** The body of a request, refused with 413 past `limit` bytes. */
async function readBody(req: IncomingMessage, limit: number, message: string): Promise<Buffer> {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, message);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, message);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/**
 * PUT /api/sessions/<id>/file-text?path=<relative path>: the files panel's 「保存」 (writeSessionText). The body is the
 * new text (`text/plain`, UTF-8), `If-Match` the quoted version the preview named, or `*` (「仍然覆盖」). `readOnly`
 * names why a session's files may not change (its workspace was deleted), 409.
 */
export function sessionFileText(workspace: string | ((cwd: string) => string), session: (id: string) => { cwd: string } | undefined,
  readOnly: (cwd: string) => string | undefined): RouteHandler {
  return async (req, res, url, { verify }) => {
    const route = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/file-text$/.exec(url.pathname);
    if (!route) return false;
    try {
      if (req.method !== 'PUT') throw new HttpError(405, 'Method not allowed.');
      const found = session(route[1]);
      if (!found) throw new HttpError(404, 'Session not found.');
      const refusal = readOnly(found.cwd);
      if (refusal) throw new HttpError(409, refusal);
      const [type, ...parameters] = (req.headers['content-type'] ?? '').split(';').map(part => part.trim().toLowerCase());
      if (type !== 'text/plain' || parameters.some(parameter => parameter.startsWith('charset=') && parameter !== 'charset=utf-8')) {
        throw new HttpError(415, 'Expected text/plain in UTF-8.');
      }
      const precondition = req.headers['if-match'];
      if (precondition === undefined) throw new HttpError(428, 'Expected If-Match: the version from the file preview, or *.');
      const match = precondition === '*' ? '*' : /^"([0-9a-f]{64})"$/.exec(precondition)?.[1];
      if (!match) throw new HttpError(400, 'Expected If-Match: the version from the file preview, or *.');
      const text = await readBody(req, maxEditBytes, 'Editing is limited to 256 KiB.');
      if (textOf(text) === undefined) throw new HttpError(415, 'The new text must be UTF-8 without control characters.');
      verify();
      json(res, 200, await writeSessionText(typeof workspace === 'string' ? workspace : workspace(found.cwd), found.cwd, url.search, match, text, () => {
        verify();
        const blocked = readOnly(found.cwd);
        if (blocked) throw new HttpError(409, blocked);
      }));
      return true;
    } catch (error) {
      if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
      throw error;
    }
  };
}

const entryTaken = (name: string) => new HttpError(409, `已有同名的文件或文件夹：${name}`);
const entryKinds = new Set(['file', 'directory']);

/** The kind of `leaf` in `directory` as the tree lists it, never through a symlink; a symlink or a special file is 404. */
async function entryKind(directory: FileHandle, leaf: string): Promise<'file' | 'directory'> {
  const stats = await lstat(`${fdPath(directory)}/${leaf}`);
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  throw notFound();
}

/**
 * Empties and removes the folder `leaf` of `parent`. Each level is opened by its held parent with O_NOFOLLOW, so a
 * symlink inside is unlinked as a name, never followed, and a folder swapped for a symlink meanwhile fails to open.
 * Names stay raw bytes: a name that is not UTF-8 is removed too.
 */
async function removeTree(parent: FileHandle, leaf: Buffer, depth: number): Promise<void> {
  if (depth > maxPathDepth) throw new HttpError(413, `文件夹层级超过 ${maxPathDepth} 层，不能在这里删除。`);
  const under = (handle: FileHandle, name: Buffer) => Buffer.concat([Buffer.from(`${fdPath(handle)}/`), name]);
  {
    await using directory = await open(under(parent, leaf), directoryFlags);
    const children: { name: Buffer; folder: boolean }[] = [];
    {
      await using reader = await opendir(fdPath(directory), { encoding: 'buffer' as BufferEncoding });
      for (let entry; (entry = await reader.read());) children.push({ name: entry.name as unknown as Buffer, folder: entry.isDirectory() });
    }
    for (const { name, folder } of children) {
      if (folder) await removeTree(directory, name, depth + 1);
      else await unlink(under(directory, name)).catch(async (error: NodeJS.ErrnoException) => {
        // A file system that gives no entry types lists a folder as neither.
        if (error.code !== 'EISDIR') throw error;
        await removeTree(directory, name, depth + 1);
      });
    }
  }
  await rmdir(under(parent, leaf));
}

type EntryRequest =
  | { op: 'create'; parent: string; name: string; kind: 'file' | 'directory' }
  | { op: 'rename'; path: string; name: string }
  | { op: 'delete'; path: string };

function parseEntryRequest(method: string | undefined, query: string, body: Record<string, unknown> | undefined): EntryRequest {
  const name = (value: unknown) => {
    if (typeof value !== 'string' || !validName(value)) throw new HttpError(400, '名称不能为空，也不能含有 / 或控制字符，不能是 . 或 ..。');
    return value;
  };
  const path = (value: unknown, root: boolean) => {
    if (typeof value !== 'string' || (value === '' ? !root : !relativeNames(value))) {
      throw new HttpError(400, 'Expected a path relative to the session directory.');
    }
    return value;
  };
  if (method === 'DELETE') return { op: 'delete', path: path(queryPath(query), false) };
  if (query) throw new HttpError(400, 'Expected the request in its body.');
  if (method === 'POST') {
    if (!entryKinds.has(body?.kind as string)) throw new HttpError(400, 'Expected kind file or directory.');
    return { op: 'create', parent: path(body?.parent, true), name: name(body?.name), kind: body!.kind as 'file' | 'directory' };
  }
  if (method === 'PATCH') return { op: 'rename', path: path(body?.path, false), name: name(body?.name) };
  throw new HttpError(405, 'Method not allowed.');
}

/**
 * The file tree's row menu: creates, renames or deletes one entry under the session's working directory, found as the
 * previews find theirs (inSessionDirectory). A name already taken is never replaced: a new entry is created
 * exclusively, and a rename never covers what holds the new name — a file links to it and drops the old name, a
 * folder renames over an empty claim of its own, the one place an empty folder left there meanwhile can still go.
 */
async function changeSessionEntry(workspace: string, cwd: string, request: EntryRequest, verify: () => void) {
  const target = request.op === 'create' ? request.parent : request.path;
  const segments = target ? target.split('/') : [];
  const leaf = request.op === 'create' ? undefined : segments.pop()!;
  return inSessionDirectory(workspace, cwd, segments, async (directory, _location, recheck) => {
    const at = (name: string) => `${fdPath(directory)}/${name}`;
    const parent = segments.join('/');
    const joined = (name: string) => parent ? `${parent}/${name}` : name;
    verify();
    if (request.op === 'create') {
      try {
        if (request.kind === 'directory') await mkdir(at(request.name), 0o777);
        else await (await open(at(request.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666)).close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw entryTaken(request.name);
        throw error;
      }
      await recheck();
      return { status: 201, body: { path: joined(request.name), kind: request.kind } };
    }
    const kind = await entryKind(directory, leaf!);
    await recheck();
    if (request.op === 'delete') {
      if (kind === 'directory') await removeTree(directory, Buffer.from(leaf!), segments.length + 1);
      else await unlink(at(leaf!));
      return { status: 200, body: { path: request.path, kind } };
    }
    if (request.name === leaf) return { status: 200, body: { path: request.path, kind } };
    if (kind === 'directory') {
      // A folder's name cannot be taken by a link, and Node has no no-replace rename: the claim-and-rename stays, so
      // an empty folder someone puts at the name in that window is still replaced.
      try {
        await mkdir(at(request.name), 0o700);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw entryTaken(request.name);
        throw error;
      }
      const claim = await lstat(at(request.name), { bigint: true });
      try {
        await rename(at(leaf!), at(request.name));
      } catch (error) {
        // Only the claim this rename made goes: an entry that took its place meanwhile is someone else's.
        const now = await lstat(at(request.name), { bigint: true }).catch(() => undefined);
        if (now?.ino === claim.ino && now.dev === claim.dev) await rmdir(at(request.name)).catch(() => undefined);
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (['EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR'].includes(code)) throw entryTaken(request.name);
        throw error;
      }
    } else {
      // A rename would cover whatever sits at the new name; the link fails on a held name instead, so only this
      // file's own names are ever at stake.
      try {
        await link(at(leaf!), at(request.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw entryTaken(request.name);
        throw error;
      }
      try {
        await unlink(at(leaf!));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          // Only this file's own second name goes: an entry that took the new name meanwhile is someone else's.
          const old = await lstat(at(leaf!), { bigint: true }).catch(() => undefined);
          const now = await lstat(at(request.name), { bigint: true }).catch(() => undefined);
          if (old && now && old.ino === now.ino && old.dev === now.dev) await unlink(at(request.name)).catch(() => undefined);
          throw error;
        }
        // The old name is gone with the file safe at the new one: the rename stands whoever removed it.
      }
    }
    return { status: 200, body: { path: joined(request.name), kind } };
  });
}

/**
 * /api/sessions/<id>/file-entry: the file tree's 新建文件 / 新建文件夹 (POST {parent, name, kind}), 重命名 (PATCH
 * {path, name}) and 删除 (DELETE ?path=, a folder with all inside it; nothing goes to a trash). It sits behind the host
 * login like every route in the list, so a step agent, which holds no host login, gets 401. `readOnly` names why a
 * session's files may not change (its workspace was deleted), 409.
 */
export function sessionFileEntry(workspace: string | ((cwd: string) => string), session: (id: string) => { cwd: string } | undefined,
  readOnly: (cwd: string) => string | undefined): RouteHandler {
  return async (req, res, url, { verify }) => {
    const route = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/file-entry$/.exec(url.pathname);
    if (!route) return false;
    const body = req.method === 'POST' || req.method === 'PATCH' ? await readJson(req, 16 * 1024) : undefined;
    const request = parseEntryRequest(req.method, url.search, body);
    const found = session(route[1]);
    if (!found) throw new HttpError(404, 'Session not found.');
    const refusal = readOnly(found.cwd);
    if (refusal) throw new HttpError(409, refusal);
    try {
      const { status, body: answer } = await changeSessionEntry(typeof workspace === 'string' ? workspace : workspace(found.cwd), found.cwd, request, () => {
        verify();
        const blocked = readOnly(found.cwd);
        if (blocked) throw new HttpError(409, blocked);
      });
      json(res, status, answer);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw notFound();
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw new HttpError(403, '主机没有权限修改这个位置。');
      if (code === 'ENAMETOOLONG') throw new HttpError(400, '名称太长。');
      throw new HttpError(500, '文件操作失败。');
    }
    return true;
  };
}
