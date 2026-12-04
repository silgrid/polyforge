import { createHash, randomUUID } from 'node:crypto';
import type { Hash } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Config } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import { issueImportToken } from './import-v02-sessions.ts';
import { writeFileAtomic } from './state-file.ts';
import type { Harness, Session, SessionInitialOptions, SessionStore } from './store.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';

// The sidebar workspace menu's 「导入」 and 「导出」 (lanes/D26-dist/MIG-UP/interface.md, 增量 2; owner 12-03, 第 4 版).
// 「导入」: the page uploads a v0.2 export package in chunks into <ws>/v02-import/.part-<id>, resumable after a dropped
// connection, a reload or a restart (the bytes on disk are the truth); once every byte is there and the whole package's
// sha256 matches the client's, it moves to <ws>/v02-import/<first 8 hex>/package/, import.json and the import token
// (import-v02-sessions.ts) are written, and the host opens an ordinary conversation in that workspace whose first
// message asks the import-v02 skill to import. The host never opens the package. The same dialog offers this Bundle's
// export tool (station/migrate-v02: export-v02.mjs and the export-v02 skill) as export-v02/ in a tar.gz, for the v0.2
// workstation. 「导出」: an ordinary conversation in the workspace whose first message runs the export-v02 skill.
// Every route is a station route behind the host login; a step agent holds no host login, so none reaches them.

/** The largest package the host takes: room for big workspaces; a larger one is copied into v02-import/ by hand. */
export const maxPackageBytes = 20 * 1024 ** 3;
/** The largest chunk one PUT carries; the client keeps each well within the station's 30 s request timeout. */
export const chunkBytes = 8 * 1024 * 1024;
/** Free space kept beyond the rest of the upload and the import's own copy. */
const headroomBytes = 1024 ** 3;
const importDirName = 'v02-import';
const partPrefix = '.part-';
const format = 'pf-v02-import/1';
const uploadsPath = '/api/import-v02/uploads';
const uploadRoute = /^\/api\/import-v02\/uploads\/([a-f0-9]{32})(\/complete)?$/;
const kitPath = '/api/import-v02/kit';
const exportPath = '/api/import-v02/export';
const kitFile = 'export-v02-kit.tar.gz';
/** Where the v0.2.4 workstation keeps Pi's and Claude Code's skills (PI_CODING_AGENT_DIR=/root/.pi/agent, HOME=/root). */
const kitDirs = ['/root/.pi/agent/skills', '/root/.claude/skills'];
const digestPattern = /^[a-f0-9]{64}$/;

/** The conversations' first messages and names (MIG-UP/interface.md §4, 增量 2), word for word. */
export const importMessage = (pkg8: string) => `用 import-v02 skill 导入 ${importDirName}/${pkg8}/import.json`;
export const importTitle = (pkg8: string) => `导入 v0.2 数据 · ${pkg8}`;
export const exportMessage = (workspace: string) => `用 export-v02 skill 导出当前工作空间 ${workspace}`;
export const exportTitle = (name: string) => `导出数据 · ${name}`;

export type ImportV02Options = {
  /** The station's state directory (the token goes under <state>/imports/<importId>/, import-v02-sessions.ts). */
  state: string;
  /** Where the import script reaches this host (the token file says it). */
  station: Pick<Config, 'host' | 'port' | 'origin'>;
  workspaces: {
    registered(): readonly { path: string; name: string }[] | undefined;
    disabledAt(path: string): boolean;
    scope: WorkspaceScope;
  };
  store: Pick<SessionStore, 'create' | 'update'>;
  available(harness: Harness): Promise<boolean>;
  initialOptions(harness: Harness): SessionInitialOptions | undefined;
  /** Delivers the first message as the owner's own (SessionHost.prompt). */
  prompt(session: Session, text: string): void;
  /** This Bundle's migrate-v02 directory (<release>/station/migrate-v02), the export kit's source; none run from source. */
  kit?: string;
  /** Free bytes on the workspace's file system; tests replace it. */
  freeBytes?: (path: string) => Promise<number>;
};

type Meta = { id: string; name: string; size: number; lastModified: number; createdAt: number };
type Located = { workspace: { path: string; name: string }; dir: string; meta: Meta; data: string; metaFile: string };
type Conversation = { id: string; title: string; harness: Harness } | { error: string };

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

function refuse(status: number, message: string, codeName: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(status, message, { code: codeName, ...extra });
}

/** The file name the package keeps on disk: letters, digits, `.`, `_` and `-`, no leading dot, at most 160 bytes. */
export function packageFileName(name: string): string {
  let safe = name.normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '');
  while (Buffer.byteLength(safe) > 160) safe = Array.from(safe).slice(0, -1).join('');
  return safe || 'package';
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= 255 &&
    value !== '.' && value !== '..' && !/[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

function readMeta(bytes: Buffer, id: string): Meta | undefined {
  try {
    const value = record(JSON.parse(bytes.toString('utf8')));
    if (value?.id === id && validName(value.name) && count(value.size) && value.size > 0 && count(value.lastModified) && count(value.createdAt)) {
      return { id, name: value.name, size: value.size, lastModified: value.lastModified, createdAt: value.createdAt };
    }
  } catch { /* unreadable */ }
}

/**
 * The conversations' options: the new-session defaults (model, permission profile), except that `workspace` and
 * `read-only` have no shell and cannot run the import or export script; those become `confirm`, the narrowest profile
 * with one (every command waits for the owner's approval).
 */
export function conversationOptions(defaults: SessionInitialOptions | undefined): SessionInitialOptions | undefined {
  if (defaults?.permissionProfile !== 'workspace' && defaults?.permissionProfile !== 'read-only') return defaults;
  return { ...defaults, permissionProfile: 'confirm' };
}

/** A ustar archive of regular files (mode 0644), as GNU tar reads it. */
function tarball(files: readonly { name: string; body: Buffer; mtime: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512);
    header.write(file.name, 0, 100, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${file.body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write(`${Math.floor(file.mtime).toString(8).padStart(11, '0')}\0`, 136);
    header.fill(' ', 148, 156);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, file.body, Buffer.alloc((512 - file.body.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export function createImportV02Upload(options: ImportV02Options): { handle: RouteHandler } {
  const { state, workspaces, store } = options;
  const freeBytes = options.freeBytes ?? (async (path: string) => {
    const stats = await statfs(path);
    return stats.bavail * stats.bsize;
  });
  /** Uploads a request is writing, verifying or removing now: a second request for one is refused. */
  const busy = new Set<string>();
  /** Each upload's sha256 so far, while its bytes arrived in order since this service started. */
  const hashers = new Map<string, { hash: Hash; at: number }>();
  let kitArchive: Promise<{ bytes: Buffer; sha256: string } | undefined> | undefined;

  function registered(path: unknown) {
    const list = workspaces.registered();
    if (!list) throw new HttpError(503, '工作空间登记文件已损坏，请先在「设置 → 工作空间」处理。');
    const entry = typeof path === 'string' ? list.find(row => row.path === path) : undefined;
    if (!entry) throw refuse(404, '工作空间未登记。', 'workspace-missing');
    return { path: entry.path, name: entry.name };
  }

  function enabled(path: unknown) {
    const entry = registered(path);
    if (workspaces.disabledAt(entry.path)) throw refuse(409, '工作空间已停用，请先启用。', 'workspace-disabled');
    return entry;
  }

  /** <ws>/v02-import, made when `create`; anything there but a real directory (a link, a file) is refused. */
  async function importDir(workspace: string, create: boolean): Promise<string | undefined> {
    const dir = join(workspace, importDirName);
    try {
      if (!(await lstat(dir)).isDirectory()) throw refuse(409, `${importDirName} 不是普通目录，请移走后重试。`, 'not-directory');
      return dir;
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      if (!create) return;
      await mkdir(dir, { mode: 0o755 });
      return dir;
    }
  }

  async function metaAt(dir: string, id: string): Promise<Meta | undefined> {
    try {
      const file = await open(join(dir, `${partPrefix}${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return readMeta(await file.readFile(), id); }
      finally { await file.close(); }
    } catch (error) {
      if (code(error) === 'ENOENT') return;
      throw error;
    }
  }

  async function received(data: string): Promise<number> {
    try {
      const info = await lstat(data);
      return info.isFile() ? info.size : 0;
    } catch (error) {
      if (code(error) === 'ENOENT') return 0;
      throw error;
    }
  }

  const located = (workspace: { path: string; name: string }, dir: string, meta: Meta): Located =>
    ({ workspace, dir, meta, data: join(dir, `${partPrefix}${meta.id}`), metaFile: join(dir, `${partPrefix}${meta.id}.json`) });

  const view = (row: Located, bytes: number) => ({ id: row.meta.id, workspace: row.workspace.path, name: row.meta.name,
    size: row.meta.size, lastModified: row.meta.lastModified, createdAt: row.meta.createdAt, received: bytes, chunkBytes });

  async function pending(workspace: { path: string; name: string }, dir: string): Promise<Located[]> {
    const rows: Located[] = [];
    for (const name of await readdir(dir)) {
      const id = /^\.part-([a-f0-9]{32})\.json$/.exec(name)?.[1];
      const meta = id && await metaAt(dir, id);
      if (meta) rows.push(located(workspace, dir, meta));
    }
    return rows.sort((a, b) => a.meta.createdAt - b.meta.createdAt || a.meta.id.localeCompare(b.meta.id));
  }

  /** The upload `id` in whichever registered workspace holds it. */
  async function locate(id: string): Promise<Located> {
    for (const entry of workspaces.registered() ?? []) {
      const dir = await importDir(entry.path, false).catch(() => undefined);
      const meta = dir && await metaAt(dir, id);
      if (dir && meta) return located({ path: entry.path, name: entry.name }, dir, meta);
    }
    throw refuse(404, '主机上没有这次上传，请重新选择文件上传。', 'not-found');
  }

  async function checkSpace(dir: string, size: number, done: number): Promise<void> {
    const needed = (size - done) + size + headroomBytes;
    const free = await freeBytes(dir);
    if (free < needed) {
      throw refuse(507, `磁盘空间不足：上传并导入这个包约需 ${gib(needed)}，主机只剩 ${gib(free)}。`, 'no-space', { needed, free });
    }
  }

  async function drop(row: Located): Promise<void> {
    hashers.delete(row.meta.id);
    await rm(row.data, { force: true });
    await rm(row.metaFile, { force: true });
  }

  /** The export kit, made once from this Bundle's files (they never change under a running station); none without them. */
  function exportKit() {
    kitArchive ??= (async () => {
      if (!options.kit) return;
      const files = [['export-v02/SKILL.md', join(options.kit, 'skills', 'export-v02', 'SKILL.md')], ['export-v02/export-v02.mjs', join(options.kit, 'export-v02.mjs')]];
      try {
        const read = await Promise.all(files.map(async ([name, path]) => ({ name, body: await readFile(path), mtime: (await stat(path)).mtimeMs / 1000 })));
        const bytes = gzipSync(tarball(read));
        return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      } catch (error) {
        if (code(error) === 'ENOENT') return;
        throw error;
      }
    })();
    return kitArchive;
  }

  async function begin(req: IncomingMessage, res: ServerResponse, verify: () => void) {
    const input = await readJson(req, 4096);
    const { name, size, lastModified } = input;
    if (!validName(name)) throw new HttpError(400, '文件名无效。');
    if (!count(size) || size === 0) throw new HttpError(400, '文件大小无效。');
    if (size > maxPackageBytes) {
      throw refuse(413, `数据包超过 ${gib(maxPackageBytes)} 上限：请把它直接拷进工作空间的 ${importDirName}/ 目录，再让 AI 导入。`, 'too-large');
    }
    if (!count(lastModified)) throw new HttpError(400, '文件修改时间无效。');
    const workspace = enabled(input.workspace);
    verify();
    const dir = (await importDir(workspace.path, true))!;
    const same = (await pending(workspace, dir)).find(row => row.meta.name === name && row.meta.size === size && row.meta.lastModified === lastModified);
    if (same) {
      const done = await received(same.data);
      await checkSpace(dir, size, done);
      return json(res, 200, { upload: view(same, done), resumed: true });
    }
    await checkSpace(dir, size, 0);
    const row = located(workspace, dir, { id: randomUUID().replaceAll('-', ''), name, size, lastModified, createdAt: Date.now() });
    await (await open(row.data, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)).close();
    writeFileAtomic(row.metaFile, `${JSON.stringify(row.meta)}\n`);
    hashers.set(row.meta.id, { hash: createHash('sha256'), at: 0 });
    json(res, 200, { upload: view(row, 0), resumed: false });
  }

  /** PUT: the bytes at `x-upload-offset`, written as they arrive; a dropped connection keeps what reached the disk. */
  async function receive(req: IncomingMessage, res: ServerResponse, id: string, verify: () => void) {
    const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (type !== 'application/octet-stream') throw new HttpError(415, 'Expected application/octet-stream.');
    const length = Number(req.headers['content-length']);
    if (req.headers['content-length'] === undefined || !count(length)) throw new HttpError(411, '缺少分块长度（content-length）。');
    if (length > chunkBytes) throw new HttpError(413, '分块超过 8 MiB。');
    const rawOffset = req.headers['x-upload-offset'];
    const offset = Number(rawOffset);
    if (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !count(offset)) throw new HttpError(400, '缺少分块位置（x-upload-offset）。');
    const row = await locate(id);
    enabled(row.workspace.path);
    if (busy.has(id)) throw refuse(409, '另一个页面正在上传这个文件。', 'busy');
    const done = await received(row.data);
    if (offset !== done) throw refuse(409, '分块位置与主机已收到的字节数不一致。', 'offset-mismatch', { received: done });
    if (offset + length > row.meta.size) throw new HttpError(400, '分块超出文件大小。');
    verify();
    busy.add(id);
    let hasher = hashers.get(id);
    if (hasher && hasher.at !== offset) { hashers.delete(id); hasher = undefined; }
    let position = offset;
    try {
      const handle = await open(row.data, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          if (position + chunk.length > offset + length) throw new HttpError(400, '分块长度与声明不符。');
          let written = 0;
          while (written < chunk.length) {
            const { bytesWritten } = await handle.write(chunk, written, chunk.length - written, position);
            hasher?.hash.update(chunk.subarray(written, written + bytesWritten));
            written += bytesWritten;
            position += bytesWritten;
          }
          if (hasher) hasher.at = position;
        }
      } catch (error) {
        if (code(error) === 'ENOSPC') throw refuse(507, '磁盘已满，上传暂停。请腾出空间后继续。', 'no-space');
        throw error;
      } finally {
        await handle.sync().catch(() => undefined);
        await handle.close();
      }
    } finally { busy.delete(id); }
    if (position !== offset + length) throw new HttpError(400, '分块长度与声明不符。');
    json(res, 200, { upload: view(row, position) });
  }

  async function sha256Of(path: string): Promise<string> {
    const hash = createHash('sha256');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    for await (const chunk of handle.createReadStream({ highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
    return hash.digest('hex');
  }

  async function readRecord(path: string): Promise<Record<string, any> | undefined> {
    try { return record(JSON.parse(await readFile(path, 'utf8'))); }
    catch (error) {
      if (code(error) === 'ENOENT') return;
      throw refuse(409, `${path} 无法读取，请移走后重试。`, 'conflict');
    }
  }

  async function bindings(workspace: string) {
    try { return (await workspaces.scope.pairs(workspace))?.map(({ profile, project }) => ({ profile, project })) ?? null; }
    catch { return null; }
  }

  /** An ordinary session in `workspace`, the host's default harness, whose first message is the owner's `message`. */
  async function startConversation(workspace: string, title: string, message: string): Promise<Conversation> {
    const harness = await options.available('pi') ? 'pi' : await options.available('claude') ? 'claude' : undefined;
    if (!harness) return { error: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。' };
    try {
      const session = store.create(harness, workspace, conversationOptions(options.initialOptions(harness)));
      store.update(session, { title });
      options.prompt(session, message);
      return { id: session.id, title, harness };
    } catch (error) {
      return { error: `未能新建对话：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Places a verified package, writes import.json and a fresh token, and opens the import conversation. */
  async function land(row: Located, digest: string) {
    const workspace = enabled(row.workspace.path);
    const dir = `${importDirName}/${digest.slice(0, 8)}`;
    const pkgDir = join(workspace.path, dir);
    const recordPath = join(pkgDir, 'import.json');
    const existing = await readRecord(recordPath);
    if (existing && existing.importId !== digest) throw refuse(409, `${dir} 已属于另一个数据包，请先移走它再上传。`, 'conflict');
    // The same package again keeps the copy already there; one deleted by hand is put back.
    const kept = record(existing?.package);
    const keptPath = typeof kept?.path === 'string' && kept.path.startsWith(`${dir}/package/`) ? kept.path : undefined;
    const keptSize = keptPath ? await stat(join(workspace.path, keptPath)).then(info => info.isFile() ? info.size : -1, () => -1) : -1;
    let pack: { path: string; name: string; size: number; sha256: string };
    if (keptPath && keptSize === row.meta.size) {
      pack = { path: keptPath, name: typeof kept!.name === 'string' ? kept!.name : row.meta.name, size: row.meta.size, sha256: digest };
      await drop(row);
    } else {
      const name = packageFileName(row.meta.name);
      await mkdir(join(pkgDir, 'package'), { recursive: true, mode: 0o755 });
      await rename(row.data, join(pkgDir, 'package', name));
      await rm(row.metaFile, { force: true });
      pack = { path: `${dir}/package/${name}`, name: row.meta.name, size: row.meta.size, sha256: digest };
    }
    const { tokenFile } = issueImportToken({ state, importId: digest, workspace: realpathSync(workspace.path), station: options.station });
    writeFileAtomic(recordPath, `${JSON.stringify({ format, importId: digest,
      createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString(),
      workspace, bindings: await bindings(workspace.path), dir, package: pack, token: tokenFile }, null, 2)}\n`);
    const session = await startConversation(workspace.path, importTitle(digest.slice(0, 8)), importMessage(digest.slice(0, 8)));
    return { import: { importId: digest, dir, importJson: `${dir}/import.json`, package: pack }, duplicate: Boolean(existing), session };
  }

  async function complete(req: IncomingMessage, res: ServerResponse, id: string, verify: () => void) {
    const input = await readJson(req, 1024);
    const digest = input.sha256;
    if (typeof digest !== 'string' || !digestPattern.test(digest)) throw new HttpError(400, '整包 sha256 无效。');
    const row = await locate(id);
    if (busy.has(id)) throw refuse(409, '另一个页面正在上传这个文件。', 'busy');
    const done = await received(row.data);
    if (done !== row.meta.size) throw refuse(409, '文件还没有传完。', 'incomplete', { received: done });
    verify();
    busy.add(id);
    try {
      const hasher = hashers.get(id);
      const actual = hasher?.at === row.meta.size ? hasher.hash.digest('hex') : await sha256Of(row.data);
      hashers.delete(id);
      if (actual !== digest) {
        await drop(row);
        throw refuse(422, '校验失败：主机收到的内容与本地文件的 sha256 不一致，已丢弃这次上传，请重新上传。', 'sha-mismatch');
      }
      json(res, 200, await land(row, actual));
    } finally { busy.delete(id); }
  }

  /** 「导出」: the export conversation in the workspace. */
  async function startExport(req: IncomingMessage, res: ServerResponse, verify: () => void) {
    const input = await readJson(req, 4096);
    if (Object.keys(input).length !== 1) throw new HttpError(400, 'Expected {workspace}.');
    const workspace = enabled(input.workspace);
    verify();
    const session = await startConversation(workspace.path, exportTitle(workspace.name), exportMessage(workspace.path));
    if ('error' in session) throw refuse(503, session.error, 'no-harness');
    json(res, 200, { session });
  }

  return {
    async handle(req, res, url, ctx) {
      const { pathname } = url;
      const method = req.method;
      if (pathname === uploadsPath) {
        if (method === 'GET') {
          const workspace = registered(url.searchParams.get('workspace'));
          const dir = await importDir(workspace.path, false);
          const rows = dir ? await pending(workspace, dir) : [];
          const uploads = await Promise.all(rows.map(async row => view(row, await received(row.data))));
          const kit = await exportKit();
          ctx.verify();
          json(res, 200, { uploads, limits: { maxBytes: maxPackageBytes, chunkBytes },
            kit: kit ? { file: kitFile, size: kit.bytes.length, sha256: kit.sha256, dirs: kitDirs } : null });
          return true;
        }
        if (url.search) throw new HttpError(400, '上传接口不接受查询参数。');
        if (method === 'POST') { await begin(req, res, ctx.verify); return true; }
        throw new HttpError(405, 'Method not allowed.');
      }
      if (pathname === kitPath) {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        const kit = await exportKit();
        if (!kit) throw refuse(404, '这台主机没有导出工具（Bundle 里缺 migrate-v02）。', 'kit-missing');
        ctx.verify();
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(kit.bytes.length),
          'content-disposition': `attachment; filename="${kitFile}"`, 'x-kit-sha256': kit.sha256 });
        res.end(kit.bytes);
        return true;
      }
      if (pathname === exportPath) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
        await startExport(req, res, ctx.verify);
        return true;
      }
      const match = uploadRoute.exec(pathname);
      if (!match) return false;
      if (url.search) throw new HttpError(400, '上传接口不接受查询参数。');
      const [, id, completing] = match;
      try {
        if (completing) {
          if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
          await complete(req, res, id, ctx.verify);
        } else if (method === 'GET') {
          const row = await locate(id);
          const bytes = await received(row.data);
          ctx.verify();
          json(res, 200, { upload: view(row, bytes) });
        } else if (method === 'PUT') {
          await receive(req, res, id, ctx.verify);
        } else if (method === 'DELETE') {
          const row = await locate(id);
          if (busy.has(id)) throw refuse(409, '另一个页面正在上传这个文件。', 'busy');
          ctx.verify();
          await drop(row);
          json(res, 200, { ok: true });
        } else throw new HttpError(405, 'Method not allowed.');
      } catch (error) {
        // A refused PUT leaves its body unread: the connection closes rather than read it.
        if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
        throw error;
      }
      return true;
    },
  };
}
