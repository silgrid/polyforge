import type { Principal } from '@polyforge/contract';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, lstat, link, mkdir, open, opendir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { PfError, failure, readDirectoryEntries, validDirectoryName } from '@polyforge/kernel';
import { contains } from './access.ts';
import { matchesMime, type Mime } from '@polyforge/contract/host';
import { matchWorkspace } from '@polyforge/contract';

const maxEntries = 200;
const maxScannedEntries = 1_000;
const maxPreviewBytes = 256 * 1024;
/** A file the editor edits came whole in one preview, and a save writes at most as much. */
export const maxEditBytes = maxPreviewBytes;
const maxImageBytes = 5 * 1024 * 1024;
const maxPathBytes = 4_096;
const maxPathDepth = 64;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textVersion = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const imageTypes = new Map<string, Mime>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);

type Route = 'files' | 'file-preview' | 'file-image';
type Entry = { name: string; path: string; kind: 'directory' | 'file' };

/** The query's one `path`, decoded once; malformed escapes and UTF-8 and a second `path` are refused. */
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
    throw failure(400, 'Expected one valid file path.');
  }
  return value ?? '';
}

/** Within the routes' length and depth, no empty, `.` or `..` name. */
export function relativeNames(path: string): boolean {
  const segments = path.split('/');
  return Buffer.byteLength(path) <= maxPathBytes && segments.length <= maxPathDepth && segments.every(validDirectoryName);
}

function requestPath(query: string, file: boolean): string {
  const path = queryPath(query);
  if (!file && !path) return '';
  if (!relativeNames(path)) throw failure(400, 'Expected a path relative to the session directory.');
  return path;
}

async function openRegular(path: string) {
  // Check before opening: a FIFO would block waiting for a writer.
  if (!(await lstat(path)).isFile()) throw notFound();
  return open(path, constants.O_RDONLY);
}

async function listDirectory(directory: string, path: string, depth: number) {
  let kept = 0;
  const { entries: rows, truncated } = await readDirectoryEntries(directory, {
    maxScanned: maxScannedEntries,
    accept(entry) {
      if (!entry.isDirectory && !entry.isFile) return false;
      const childPath = path ? `${path}/${entry.name}` : entry.name;
      if (Buffer.byteLength(childPath) > maxPathBytes) return false;
      if (depth === maxPathDepth || kept === maxEntries) return 'stop';
      kept++;
      return true;
    },
  });
  const entries: Entry[] = rows.map(entry => ({ name: entry.name, path: path ? `${path}/${entry.name}` : entry.name,
    kind: entry.isDirectory ? 'directory' : 'file' }));
  entries.sort((a, b) => a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) :
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { path, entries, truncated };
}

function notFound(): PfError {
  return failure(404, 'Session file or directory not found.');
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
 * Undefined unless it is UTF-8 without control characters other than tab, LF and CR. With `cut` (bytes cut at a cap) a
 * final partial code point is omitted without inserting U+FFFD.
 */
function textOf(bytes: Buffer, cut = false): string | undefined {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: cut }); }
  catch { return undefined; }
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text) ? undefined : text;
}

/**
 * Whether a new file can take this one's place as it is: it has one name (a rename would leave another name on the old
 * text), this process may write it and its directory, and the new file can take its owner and group.
 */
async function replaceable(path: string, stats: Stats): Promise<boolean> {
  if (stats.nlink !== 1) return false;
  const uid = process.getuid!();
  if (uid !== 0 && (stats.uid !== uid || ![process.getgid!(), ...process.getgroups!()].includes(stats.gid))) return false;
  try {
    await access(path, constants.W_OK);
    await access(dirname(path), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readFile(location: string, path: string, image: boolean, readOnly: boolean) {
  await using file = await openRegular(location);
  const stats = await file.stat();
  const { size } = stats;
  if (image) {
    const mime = imageTypes.get(extname(path).toLowerCase());
    if (!mime) throw failure(415, 'Image preview requires a PNG, JPEG, GIF or WebP file.', { size });
    if (size > maxImageBytes) throw failure(413, 'Image preview is limited to 5 MiB.', { size });
    const bytes = await readBytes(file, size);
    if (!matchesMime(bytes, mime)) throw failure(415, 'Image content does not match its file extension.', { size });
    return { path, mime, data: bytes.toString('base64'), size };
  }
  const bytes = await readBytes(file, maxPreviewBytes + 1);
  const truncated = bytes.length > maxPreviewBytes;
  const text = textOf(bytes.subarray(0, maxPreviewBytes), truncated);
  if (text === undefined) throw failure(415, 'Preview requires UTF-8 text.', { size });
  if (truncated) return { path, text, truncated, size };
  // The whole file is in hand: the editor saves against this version.
  return { path, text, truncated, size, version: textVersion(bytes),
    writable: !readOnly && await replaceable(location, stats) };
}

async function inSessionDirectory<T>(workspace: string, cwd: string, segments: string[],
  use: (directory: string) => Promise<T>): Promise<T> {
  const unauthorized = () => failure(403, 'Session working directory is no longer authorized.');
  if (!isAbsolute(cwd) || cwd.length > maxPathBytes || !contains(workspace, cwd)) throw unauthorized();
  try {
    const path = join(cwd, ...segments);
    const directory = await realpath(path);
    // Workspace and session roots are canonical; the tree does not expose symlinked folders.
    if (!contains(workspace, directory) || directory !== path) throw segments.length ? notFound() : unauthorized();
    return await use(directory);
  } catch (error) {
    if (error instanceof PfError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (!code) throw error;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw notFound();
    if (code === 'EACCES' || code === 'EPERM') throw failure(403, 'Cannot access session file path.');
    throw failure(500, 'Could not read session files.');
  }
}

/** `readOnly`: the session is history (its workspace was deleted), so a preview never offers to edit. */
export async function readSessionFiles(workspace: string, cwd: string, query: string, route: Route, readOnly = false) {
  const path = requestPath(query, route !== 'files');
  const segments = path ? path.split('/') : [];
  const leaf = route !== 'files' ? segments.pop()! : undefined;
  return inSessionDirectory(workspace, cwd, segments, async directory => leaf
    ? readFile(join(directory, leaf), path, route === 'file-image', readOnly)
    : listDirectory(directory, path, segments.length));
}

/** `scanned`: entries read; `deadline`: a workspace search ends by it (`Date.now()`). */
export type SearchLimits = { matches: number; scanned: number; deadline?: number };
const searchLimits: SearchLimits = { matches: 20, scanned: 200_000 };
/** A repository's object store and installed packages. */
const unsearched = new Set(['.git', 'node_modules']);

/** Left out of the index at a workspace's root: its tickets' copies of the code, and temporary output. */
const unlisted = new Set(['capsules', 'scratch']);

/** A failure that leaves one folder or file out of a walk (it went away, or cannot be opened); any other is thrown. */
function skipped(error: unknown): void {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
}

async function folderEntries(root: string, segments: string[], count: () => boolean) {
  const entries: { name: string; directory: boolean }[] = [];
  try {
    // Node accepts raw directory names even though @types/node omits this option for opendir.
    await using reader = await opendir(join(root, ...segments), { encoding: 'buffer' as BufferEncoding });
    for (let entry; (entry = await reader.read());) {
      if (!count()) break;
      if (!entry.isDirectory() && !entry.isFile() || !Buffer.isBuffer(entry.name)) continue;
      let name: string;
      try { name = utf8.decode(entry.name); }
      catch { continue; }
      if (validDirectoryName(name)) entries.push({ name, directory: entry.isDirectory() });
    }
  } catch (error) {
    skipped(error);
    return;
  }
  return entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** `scanned`: entries read. */
export type IndexLimits = { files: number; scanned: number };
const indexLimits: IndexLimits = { files: 5000, scanned: 200_000 };

/**
 * What git lists below `location`, as paths relative to it: tracked files and untracked ones no ignore rule covers
 * (`files`), every folder above one, and the folders git lists whole (an untracked repository inside, `dir/`).
 * Undefined outside a repository or when git cannot answer. Only a filter: the walk still skips symlinks.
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
 * GET /api/sessions/<id>/file-index: the paths of the regular files below the session's directory, for the composer's
 * 「@」 menu. Breadth-first, each folder's names in order, so shallower files come first. Symlinks, .git and node_modules
 * are left out, and in a git repository whatever git does not list. `truncated`: a cap cut the list short.
 */
export async function indexSessionFiles(workspace: string, cwd: string, query: string, limits = indexLimits) {
  if (query) throw failure(400, 'The file index does not accept query parameters.');
  return inSessionDirectory(workspace, cwd, [], async root => {
    const git = await gitListing(root);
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
          if (cwd === workspace && !segments.length && unlisted.has(name)) continue;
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
    return { files, truncated };
  });
}

/**
 * GET /api/sessions/<id>/file-search?path=: the files below the session's directory whose path is `path` or ends with
 * `/` + `path`, for a reply's file link whose path is not where it says. Breadth-first, so shallower places come first.
 * A path of several names is looked up below each folder named like its first one as soon as the walk lists that
 * folder: a repository's path is found however deep the repository lies. A lookup counts as one entry read;
 * `truncated`: a cap cut the list short. Unreadable folders, symlinks, .git and node_modules are skipped.
 */
export async function searchSessionFiles(workspace: string, cwd: string, query: string, limits = searchLimits) {
  const path = requestPath(query, true);
  const [first, ...rest] = path.split('/');
  const leaf = rest.pop();
  return inSessionDirectory(workspace, cwd, [], async root => {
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
    const queue: string[][] = [[]];
    for (let next = 0; next < queue.length && !truncated; next += 1) {
      const segments = queue[next];
      const entries = await folderEntries(root, segments, count);
      if (!entries) continue;
      candidate: for (const { name, directory } of entries) {
        if (truncated) break;
        if (!directory) {
          if (leaf === undefined && name === first) found([...segments, name].join('/'));
          continue;
        }
        if (unsearched.has(name)) continue;
        if (segments.length + 2 <= maxPathDepth) queue.push([...segments, name]);
        if (leaf === undefined || name !== first || segments.length + 1 + rest.length + 1 > maxPathDepth || !count()) continue;
        try {
          // The suffix lookup skips the walk's directory entries, so check its intermediate names too.
          let parent = join(root, ...segments, name);
          for (const part of rest) {
            parent = join(parent, part);
            if (!(await lstat(parent)).isDirectory()) continue candidate;
          }
          if ((await lstat(join(parent, leaf))).isFile()) found([...segments, path].join('/'));
        } catch (error) {
          skipped(error);
        }
      }
    }
    return { path, matches, truncated };
  });
}

/** `id`: its workspacePlaceId. */
export type WorkspacePlace = { id: string; name: string; path: string };
/** `workspace`: the place id; `path`: below the workspace's folder `root`. */
export type WorkspaceMatch = { workspace: string; name: string; root: string; path: string };

/**
 * The files panel reads another workspace than the session's directory through /api/sessions/<place id>/…. Stable for
 * the folder, and never a session's id (those are UUIDs).
 */
export function workspacePlaceId(path: string): string {
  return `workspace-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`;
}

/** For all workspaces together; each keeps the session search's caps. */
const workspaceSearchMs = 5_000;

/**
 * GET /api/sessions/<id>/workspace-search?path=: where a reply's file link lies among the host's registered workspaces,
 * once the session's own places missed it. An absolute `path` names the innermost workspace that holds it, without
 * reading the disk: the files panel's open checks the file. A relative one is looked up by suffix in each workspace but
 * `skip` (the session's directory, searched already): they share the match cap and the time (`ms`), each has the scan
 * cap. A workspace the file routes cannot read is left out.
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
    if (below && !relativeNames(below)) throw failure(400, 'Expected a file path.');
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
      if (error instanceof PfError && error.httpStatus !== 500) continue;
      throw error;
    }
    matches.push(...found.matches.map(below => match(place, below)));
    truncated ||= found.truncated;
  }
  return { path, matches, truncated };
}

const downloadChunkBytes = 256 * 1024;
type Location = { workspace: string; cwd: string; query: string };
type Checked = Location & { verify(): void };
type Span = { start: number; end: number };
type Download = Checked & {
  range?: string;
  ifRange?: string;
  head?: boolean;
  send(meta: { name: string; size: number; etag: string; modified: string; range?: Span | 'unsatisfiable' },
    chunks: AsyncIterable<Buffer>): Promise<void>;
};

function byteRange(header: string | undefined, size: number) {
  if (!header || size === 0) return;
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

async function download(_principal: Principal, input: Download, signal: AbortSignal) {
  const { workspace, cwd, verify } = input;
  const path = requestPath(input.query, true);
  const segments = path.split('/');
  const leaf = segments.pop()!;
  await inSessionDirectory(workspace, cwd, segments, async directory => {
    const named = join(directory, leaf);
    await using file = await openRegular(named);
    const { dev, ino, size: bytes, mtimeNs, mtimeMs } = await file.stat({ bigint: true });
    verify();
    const size = Number(bytes);
    const etag = `"${createHash('sha256').update(`${dev}:${ino}:${bytes}:${mtimeNs}`).digest('hex').slice(0, 32)}"`;
    const modified = new Date(Number(mtimeMs)).toUTCString();
    const range = input.head || (input.ifRange !== undefined && input.ifRange !== etag && input.ifRange !== modified)
      ? undefined : byteRange(input.range, size);
    async function* chunks() {
      if (input.head || range === 'unsatisfiable' || !size) return;
      const { start, end } = range ?? { start: 0, end: size - 1 };
      let sent = 0;
      for await (const chunk of file.createReadStream({ start, end, signal, highWaterMark: downloadChunkBytes, autoClose: false })) {
        verify();
        sent += chunk.length;
        yield chunk as Buffer;
      }
      if (sent !== end - start + 1) throw failure(409, 'Session file changed during the download.');
    }
    await input.send({ name: leaf, size, etag, modified, range }, chunks());
  });
}

function changedSince(): PfError {
  return failure(412, 'Session file changed since it was read.');
}

/**
 * The files panel's 「保存」 of one existing regular file. The file must be what the editor had whole and, unless `match`
 * is `*`, still have the version it read (412 otherwise; checked again just before the swap). The text goes to a new
 * synced file beside it (mode, owner and group copied) that is renamed over it, so a reader sees the old text or the
 * new, never a part.
 */
async function writeSessionText(workspace: string, cwd: string, query: string, match: string, text: Buffer, verify: () => void) {
  const path = requestPath(query, true);
  const segments = path.split('/');
  const leaf = segments.pop()!;
  return inSessionDirectory(workspace, cwd, segments, async directory => {
    const named = join(directory, leaf);
    await using file = await openRegular(named);
    const stats = await file.stat();
    const unchanged = async () => {
      const bytes = await readBytes(file, maxEditBytes + 1);
      if (bytes.length > maxEditBytes) throw failure(413, 'Editing is limited to 256 KiB.');
      if (textOf(bytes) === undefined) throw failure(415, 'Editing requires UTF-8 text.');
      if (match !== '*' && textVersion(bytes) !== match) throw changedSince();
    };
    await unchanged();
    if (!await replaceable(named, stats)) throw failure(403, 'The workstation cannot replace this file as it is.');
    const temporary = join(directory, `.pf-edit-${randomUUID()}.tmp`);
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
      await unchanged();
      verify();
      await rename(temporary, named);
    } catch (error) {
      // The name is this save's own (a random UUID): removing it cannot remove anyone else's file.
      await unlink(temporary).catch(() => undefined);
      // inSessionDirectory answers a vanished path (404) and a refused one (403); anything else failed the write.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (error instanceof PfError || ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(code)) throw error;
      throw failure(500, 'Could not write the session file.');
    }
    // The rename itself survives a crash once the directory is synced.
    await using parent = await open(directory, constants.O_RDONLY).catch(() => undefined);
    await parent?.sync().catch(() => undefined);
    return { path, version: textVersion(text), size: text.length };
  });
}

const entryTaken = (name: string) => failure(409, `已有同名的文件或文件夹：${name}`);
const entryKinds = new Set(['file', 'directory']);

/** Never through a symlink; a symlink or a special file is 404. */
async function entryKind(directory: string, leaf: string): Promise<'file' | 'directory'> {
  const stats = await lstat(join(directory, leaf));
  if (stats.isDirectory()) return 'directory';
  if (stats.isFile()) return 'file';
  throw notFound();
}

// Names stay raw bytes so a non-UTF-8 child can be removed too.
async function removeTree(directory: Buffer, depth: number): Promise<void> {
  if (depth > maxPathDepth) throw failure(413, `文件夹层级超过 ${maxPathDepth} 层，不能在这里删除。`);
  const children: { name: Buffer; folder: boolean }[] = [];
  {
    await using reader = await opendir(directory, { encoding: 'buffer' as BufferEncoding });
    for (let entry; (entry = await reader.read());) children.push({ name: entry.name as unknown as Buffer, folder: entry.isDirectory() });
  }
  for (const { name, folder } of children) {
    const child = Buffer.concat([directory, Buffer.from('/'), name]);
    if (folder) await removeTree(child, depth + 1);
    else await unlink(child).catch(async (error: NodeJS.ErrnoException) => {
      // A file system that gives no entry types lists a folder as neither.
      if (error.code !== 'EISDIR') throw error;
      await removeTree(child, depth + 1);
    });
  }
  await rmdir(directory);
}

type EntryRequest =
  | { op: 'create'; parent: string; name: string; kind: 'file' | 'directory' }
  | { op: 'rename'; path: string; name: string }
  | { op: 'delete'; path: string };

function parseEntryRequest(op: EntryRequest['op'], query: string, body: Record<string, unknown> | undefined): EntryRequest {
  const name = (value: unknown) => {
    if (typeof value !== 'string' || !validDirectoryName(value)) throw failure(400, '名称不能为空，也不能含有 / 或控制字符，不能是 . 或 ..。');
    return value;
  };
  const path = (value: unknown, root: boolean) => {
    if (typeof value !== 'string' || (value === '' ? !root : !relativeNames(value))) {
      throw failure(400, 'Expected a path relative to the session directory.');
    }
    return value;
  };
  if (op === 'delete') return { op: 'delete', path: path(queryPath(query), false) };
  if (query) throw failure(400, 'Expected the request in its body.');
  if (op === 'create') {
    if (!entryKinds.has(body?.kind as string)) throw failure(400, 'Expected kind file or directory.');
    return { op: 'create', parent: path(body?.parent, true), name: name(body?.name), kind: body!.kind as 'file' | 'directory' };
  }
  return { op: 'rename', path: path(body?.path, false), name: name(body?.name) };
}

/**
 * A name already taken is never replaced: a new entry is created exclusively, a file is renamed by linking the new name
 * and dropping the old one, and a folder renames over an empty claim of its own, the one place an empty folder left
 * there meanwhile can still go.
 */
async function changeSessionEntry(workspace: string, cwd: string, request: EntryRequest, verify: () => void) {
  const target = request.op === 'create' ? request.parent : request.path;
  const segments = target ? target.split('/') : [];
  const leaf = request.op === 'create' ? undefined : segments.pop()!;
  return inSessionDirectory(workspace, cwd, segments, async directory => {
    const at = (name: string) => join(directory, name);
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
      return { status: 201, body: { path: joined(request.name), kind: request.kind } };
    }
    const kind = await entryKind(directory, leaf!);
    if (request.op === 'delete') {
      if (kind === 'directory') await removeTree(Buffer.from(at(leaf!)), segments.length + 1);
      else await unlink(at(leaf!));
      return { status: 200, body: { path: request.path, kind } };
    }
    if (request.name === leaf) return { status: 200, body: { path: request.path, kind } };
    if (kind === 'directory') {
      // A folder's name cannot be taken by a link, and Node has no no-replace rename: an empty folder someone puts at
      // the name after the claim is still replaced.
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
      // A rename would cover whatever sits at the new name; the link fails on a held name.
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

export const files = {
  download,
  async save(_principal: Principal, { workspace, cwd, query, text, match, verify }: Checked & { text: Buffer; match: string }, signal: AbortSignal) {
    if (text.length > maxEditBytes) throw failure(413, 'Editing is limited to 256 KiB.');
    if (textOf(text) === undefined) throw failure(415, 'The new text must be UTF-8 without control characters.');
    signal.throwIfAborted();
    verify();
    return writeSessionText(workspace, cwd, query, match, text, verify);
  },
  async entry(_principal: Principal, input: Checked & { op: EntryRequest['op']; body?: Record<string, unknown> }, signal: AbortSignal) {
    const request = parseEntryRequest(input.op, input.query, input.body);
    signal.throwIfAborted();
    try {
      return await changeSessionEntry(input.workspace, input.cwd, request, input.verify);
    } catch (error) {
      if (error instanceof PfError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (!code) throw error;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') throw notFound();
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw failure(403, '主机没有权限修改这个位置。');
      if (code === 'ENAMETOOLONG') throw failure(400, '名称太长。');
      throw failure(500, '文件操作失败。');
    }
  },
};
