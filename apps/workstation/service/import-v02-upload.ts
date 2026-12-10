import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { EXPORT_CONTRACT, exportKit, kitUrl } from '../migrate-v02/kit.mjs';
import type { Config } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import { issueImportToken } from './import-v02-sessions.ts';
import { writeFileAtomic } from './state-file.ts';
import type { Harness, Session, SessionInitialOptions, SessionStore } from './store.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';
import { presets } from '@polyforge/harness/access';
import { errorText } from '@polyforge/pf-core/errors';

// The v0.2 → v0.3 migration's host side, behind the host login (a step agent holds none, so it reaches none of it):
//   GET  /api/import-v02/kit     the published export skill's address and sha256 (this Bundle's own copy, kit.mjs) and
//                                the package contract, for the 「数据迁移」 page's prompt;
//   POST /api/import-v02/import  the one package the owner dropped into <ws>/v02-import/, hashed and landed under
//                                v02-import/<first 8 hex>/package/ with import.json and the import token
//                                (import-v02-sessions.ts), then an ordinary conversation that asks the import-v02 skill
//                                to import it; the host never opens the package;
//   POST /api/import-v02/export  the workspace menu's 「导出」: a conversation that runs the export-v02 skill.

export const importDirName = 'v02-import';
export const importFormat = 'pf-v02-import/1';
const kitPath = '/api/import-v02/kit';
const importPath = '/api/import-v02/import';
const exportPath = '/api/import-v02/export';
const digestPattern = /^[a-f0-9]{64}$/;
/** What the owner drops into v02-import/: an export package as export-v02.mjs names it, or renamed. */
const droppedPackage = /^[^.].*\.tar\.gz$/;

/** The conversations' first messages and names (MIG-UP/interface.md §4, 增量 2), word for word. */
export const importMessage = (pkg8: string) => `用 import-v02 skill 导入 ${importDirName}/${pkg8}/import.json`;
export const importTitle = (pkg8: string) => `导入 v0.2 数据 · ${pkg8}`;
export const exportMessage = (workspace: string) => `用 export-v02 skill 导出当前工作空间 ${workspace}`;
export const exportTitle = (name: string) => `导出数据 · ${name}`;

export type PackageWorkspace = { path: string; name: string };
/** What landing a package and opening its conversation need from the host. */
export type ImportV02Deps = {
  /** The station's state directory (the token goes under <state>/imports/<importId>/, import-v02-sessions.ts). */
  state: string;
  /** Where the import script reaches this host (the token file says it). */
  station: Pick<Config, 'host' | 'port' | 'origin'>;
  workspaces: {
    registered(): readonly PackageWorkspace[] | undefined;
    disabledAt(path: string): boolean;
    scope: WorkspaceScope;
  };
  store: Pick<SessionStore, 'create' | 'update'>;
  available(harness: Harness): Promise<boolean>;
  initialOptions(harness: Harness): SessionInitialOptions | undefined;
  /** Delivers the first message as the owner's own (SessionHost.prompt). */
  prompt(session: Session, text: string): void;
};
export type Conversation = { id: string; title: string; harness: Harness } | { error: string };
/** A landed package; `path` is relative to the workspace. */
export type LandedPackage = { path: string; name: string; size: number; sha256: string };
export type LandInput = {
  /** A registered, enabled workspace's path. */
  workspace: string;
  /** The package's absolute path. */
  file: string;
  /** The package's name as shown (import.json's package.name); on disk it is packageFileName(name). */
  name: string;
  /** Its size in bytes, which the file must have. */
  size: number;
  /** The whole package's sha256 (lowercase hex); landPackage does not hash it again. */
  sha256: string;
};
export type Landed = {
  import: { importId: string; dir: string; importJson: string; package: LandedPackage };
  /** import.json was already there (the same package again): a new token and a new conversation. */
  duplicate: boolean;
  session: Conversation;
};
/** The page's prompt material: the published export skill (null in a service run from source) and the contract. */
export type KitInfo = { contract: string; kit: { url: string; sha256: string; size: number } | null };

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function refuse(status: number, message: string, codeName: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(status, message, { code: codeName, ...extra });
}

/** The file name the package keeps on disk: letters, digits, `.`, `_` and `-`, no leading dot, at most 160 bytes. */
export function packageFileName(name: string): string {
  let safe = name.normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '');
  while (Buffer.byteLength(safe) > 160) safe = Array.from(safe).slice(0, -1).join('');
  return safe || 'package';
}

/** Where a package lands, relative to its workspace: v02-import/<first 8 hex>/package/<packageFileName(name)>. */
export function packagePath(sha256: string, name: string): string {
  return `${importDirName}/${sha256.slice(0, 8)}/package/${packageFileName(name)}`;
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= 255 &&
    value !== '.' && value !== '..' && !/[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

/**
 * The conversations' options: the new-session defaults (model, authorization point), except that a hard point has no
 * shell and cannot run the import or export script; it becomes 按需确认, the narrowest preset with one (every edit and
 * command waits for the owner's approval).
 */
export function conversationOptions(defaults: SessionInitialOptions | undefined): SessionInitialOptions | undefined {
  if (defaults?.access?.enforce !== 'hard') return defaults;
  return { ...defaults, access: presets.ask };
}

/** Whether `path` is a directory now (followed through links, as the workspace's own path is). */
function directoryAt(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** A workspace whose directory is gone, and how to bring it back. */
export function workspaceDirMissing(workspace: PackageWorkspace): string {
  return `工作空间 ${workspace.name} 的目录 ${workspace.path} 不在了。请在这台主机的终端执行 mkdir -p '${workspace.path}' 重新建好它，`
    + '或在「设置 → 工作空间」移除这个工作空间后重新添加。';
}

/**
 * The registered workspace at `path`, refused when the registry is unreadable, it is not registered, disabled, or its
 * directory is gone.
 */
export function enabledWorkspace(workspaces: ImportV02Deps['workspaces'], path: unknown): PackageWorkspace {
  const list = workspaces.registered();
  if (!list) throw new HttpError(503, '工作空间登记文件已损坏，请先在「设置 → 工作空间」处理。');
  const entry = typeof path === 'string' ? list.find(row => row.path === path) : undefined;
  if (!entry) throw refuse(404, '工作空间未登记。', 'workspace-missing');
  if (workspaces.disabledAt(entry.path)) throw refuse(409, '工作空间已停用，请先启用。', 'workspace-disabled');
  const workspace = { path: entry.path, name: entry.name };
  if (!directoryAt(entry.path)) throw refuse(409, workspaceDirMissing(workspace), 'workspace-dir-missing');
  return workspace;
}

/** <ws>/v02-import, made when `create`; anything there but a real directory (a link, a file) is refused. */
export async function importDir(workspace: string, create: boolean): Promise<string | undefined> {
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

/** A JSON record such as import.json; none when the file is absent, refused as a conflict when it cannot be read. */
export async function readRecord(path: string): Promise<Record<string, any> | undefined> {
  try { return record(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (code(error) === 'ENOENT') return;
    throw refuse(409, `${path} 无法读取，请移走后重试。`, 'conflict');
  }
}

/** The workspace's AIHub bindings for import.json; null when they cannot be read (unknown, not empty). */
export async function bindings(scope: WorkspaceScope, workspace: string): Promise<{ profile: string; project: string }[] | null> {
  try { return (await scope.pairs(workspace))?.map(({ profile, project }) => ({ profile, project })) ?? null; }
  catch { return null; }
}

/** An ordinary session in `workspace`, the host's default harness, whose first message is the owner's `message`. */
export async function startConversation(deps: Pick<ImportV02Deps, 'store' | 'available' | 'initialOptions' | 'prompt'>,
  workspace: string, title: string, message: string): Promise<Conversation> {
  const harness = await deps.available('pi') ? 'pi' : await deps.available('claude') ? 'claude' : undefined;
  if (!harness) return { error: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。' };
  try {
    const session = deps.store.create(harness, workspace, conversationOptions(deps.initialOptions(harness)));
    deps.store.update(session, { title });
    deps.prompt(session, message);
    return { id: session.id, title, harness };
  } catch (error) {
    return { error: `未能新建对话：${errorText(error)}` };
  }
}

/** The size of the regular file at `path` (a link is not one); -1 when there is none. */
const fileSize = (path: string) => lstat(path).then(info => info.isFile() ? info.size : -1, () => -1);

/**
 * Lands a package: moved under v02-import/<first 8 hex>/package/ (the same package again keeps the copy already there
 * and drops this one), import.json and a fresh token written, the import conversation opened.
 */
export async function landPackage(deps: ImportV02Deps, input: LandInput): Promise<Landed> {
  const { file, name, size, sha256: digest } = input;
  if (typeof digest !== 'string' || !digestPattern.test(digest)) throw new HttpError(400, '整包 sha256 无效。');
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, '文件大小无效。');
  if (!validName(name)) throw new HttpError(400, '文件名无效。');
  const workspace = enabledWorkspace(deps.workspaces, input.workspace);
  await importDir(workspace.path, true);
  const dir = `${importDirName}/${digest.slice(0, 8)}`;
  const pkgDir = join(workspace.path, dir);
  const recordPath = join(pkgDir, 'import.json');
  const existing = await readRecord(recordPath);
  if (existing && existing.importId !== digest) throw refuse(409, `${dir} 已属于另一个数据包，请先移走它再导入。`, 'conflict');
  if (await fileSize(file) !== size) throw refuse(409, '数据包不在原处，或大小变了，请重新放入后再点「导入」。', 'package-missing');
  let pack: LandedPackage;
  // The same package again keeps the copy already there; one deleted by hand is put back.
  const kept = record(existing?.package);
  const keptPath = typeof kept?.path === 'string' && kept.path.startsWith(`${dir}/package/`) ? kept.path : undefined;
  if (keptPath && await fileSize(join(workspace.path, keptPath)) === size) {
    pack = { path: keptPath, name: typeof kept!.name === 'string' ? kept!.name : name, size, sha256: digest };
    await rm(file, { force: true });
  } else {
    pack = { path: packagePath(digest, name), name, size, sha256: digest };
    await mkdir(join(pkgDir, 'package'), { recursive: true, mode: 0o755 });
    await rename(file, join(workspace.path, pack.path));
  }
  const { tokenFile } = issueImportToken({ state: deps.state, importId: digest, workspace: realpathSync(workspace.path), station: deps.station });
  writeFileAtomic(recordPath, `${JSON.stringify({ format: importFormat, importId: digest,
    createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString(),
    workspace, bindings: await bindings(deps.workspaces.scope, workspace.path), dir, package: pack, token: tokenFile }, null, 2)}\n`);
  const session = await startConversation(deps, workspace.path, importTitle(digest.slice(0, 8)), importMessage(digest.slice(0, 8)));
  return { import: { importId: digest, dir, importJson: `${dir}/import.json`, package: pack }, duplicate: Boolean(existing), session };
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * 「导入」: the one package at the top of <ws>/v02-import/, hashed and landed. None, or more than one, is refused with
 * the directory named, so the page can say where to put it.
 */
export async function importDropped(deps: ImportV02Deps, path: unknown): Promise<Landed> {
  const workspace = enabledWorkspace(deps.workspaces, path);
  const dir = await importDir(workspace.path, false);
  const names: { name: string; size: number }[] = [];
  for (const name of dir ? (await readdir(dir)).sort() : []) {
    if (!droppedPackage.test(name)) continue;
    const size = await fileSize(join(dir!, name));
    if (size > 0) names.push({ name, size });
  }
  const where = `${importDirName}/`;
  if (!names.length) throw refuse(409, `${where} 里没有数据包：请把导出的 .tar.gz 放进去再点「导入」。`, 'no-package');
  if (names.length > 1) {
    throw refuse(409, `${where} 里有 ${names.length} 个数据包（${names.map(item => item.name).join('、')}），请只留要导入的那一个。`,
      'several-packages', { packages: names.map(item => item.name) });
  }
  const [{ name, size }] = names;
  const file = join(dir!, name);
  return landPackage(deps, { workspace: workspace.path, file, name, size, sha256: await hashFile(file) });
}

const kitInfos = new Map<string, KitInfo>();

/** The export skill this Bundle carries (migrate-v02 directory `dir`), as the home page publishes it; made once per directory. */
export function kitInfo(dir: string | undefined): KitInfo {
  if (!dir) return { contract: EXPORT_CONTRACT, kit: null };
  let info = kitInfos.get(dir);
  if (!info) {
    try {
      const { bytes, sha256 } = exportKit(dir);
      info = { contract: EXPORT_CONTRACT, kit: { url: kitUrl(sha256), sha256, size: bytes.length } };
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      info = { contract: EXPORT_CONTRACT, kit: null };
    }
    kitInfos.set(dir, info);
  }
  return info;
}

export type MigrationOptions = ImportV02Deps & {
  /** This Bundle's migrate-v02 directory, the export skill's source; absent in a service run from source. */
  kit?: string;
};

export function createImportV02Upload(options: MigrationOptions): { handle: RouteHandler } {
  /** One workspace path in the body, checked before the login's origin check lets the write through. */
  async function workspaceOf(req: IncomingMessage, verify: () => void): Promise<string> {
    const input = await readJson(req, 4096);
    if (Object.keys(input).length !== 1 || typeof input.workspace !== 'string') throw new HttpError(400, 'Expected {workspace}.');
    verify();
    return input.workspace;
  }

  /** 「导出」: the export conversation in the workspace. */
  async function startExport(req: IncomingMessage, res: ServerResponse, verify: () => void) {
    const workspace = enabledWorkspace(options.workspaces, await workspaceOf(req, verify));
    const session = await startConversation(options, workspace.path, exportTitle(workspace.name), exportMessage(workspace.path));
    if ('error' in session) throw refuse(503, session.error, 'no-harness');
    json(res, 200, { session });
  }

  return {
    async handle(req, res, url, ctx) {
      const path = url.pathname;
      if (path !== kitPath && path !== importPath && path !== exportPath) return false;
      if (url.search) throw new HttpError(400, 'Migration routes do not accept query parameters.');
      if (path === kitPath) {
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        json(res, 200, kitInfo(options.kit));
        return true;
      }
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      if (path === exportPath) await startExport(req, res, ctx.verify);
      else json(res, 200, await importDropped(options, await workspaceOf(req, ctx.verify)));
      return true;
    },
  };
}
