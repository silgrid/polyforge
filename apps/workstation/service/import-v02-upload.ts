import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Config } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import { issueImportToken } from './import-v02-sessions.ts';
import { writeFileAtomic } from './state-file.ts';
import type { Harness, Session, SessionInitialOptions, SessionStore } from './store.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';
import { presets } from '@polyforge/harness/access';
import { errorText } from '@polyforge/pf-core/errors';
import { EXPORT_KIT_FILE, fillExportGuide } from '@polyforge/shared';
import type { ExportGuide } from '@polyforge/shared';

// Landing a v0.2 export package (lanes/D29/MIGX-LAND/interface.md). The 「数据迁移」 panel's transfer (migrations.ts)
// leaves a verified package in a workspace; landPackage puts it under <ws>/v02-import/<first 8 hex>/package/ (or takes
// it there), writes import.json and the import token (import-v02-sessions.ts), and opens an ordinary conversation in
// that workspace whose first message asks the import-v02 skill to import. The host never opens the package. exportKit
// is this Bundle's export tool (station/migrate-v02: export-v02.mjs, the export-v02 skill and export-guide.json's text
// as 使用说明.txt) as export-v02/ in a tar.gz, for the v0.2 workstation. The sidebar workspace menu's 「导出」 is the one route left here: an ordinary
// conversation in the workspace whose first message runs the export-v02 skill. It is a station route behind the host
// login; a step agent holds no host login, so it never reaches it.

export const importDirName = 'v02-import';
export const importFormat = 'pf-v02-import/1';
export const kitFile = EXPORT_KIT_FILE;
/** Free space kept beyond the rest of the transfer and the import's own copy. */
const headroomBytes = 1024 ** 3;
const exportPath = '/api/import-v02/export';
const digestPattern = /^[a-f0-9]{64}$/;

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
  /** The whole package's sha256, already verified (lowercase hex); landPackage does not hash it again. */
  sha256: string;
  /** The file is already in <ws>/v02-import/<first 8 hex>/package/: it is neither moved nor deleted. */
  placed?: boolean;
};
export type Landed = {
  import: { importId: string; dir: string; importJson: string; package: LandedPackage };
  /** import.json was already there (the same package again): a new token and a new conversation. */
  duplicate: boolean;
  session: Conversation;
};
export type ExportKit = { bytes: Buffer; sha256: string };

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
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
export function directoryAt(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** A workspace whose directory is gone, and how to bring it back (polyforge#319 e: not a bare 500 at the transfer). */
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

/** Room for the rest of the transfer, the import's own copy and 1 GiB more; any package size, given the room. */
export async function checkSpace(dir: string, size: number, received: number,
  freeBytes: (path: string) => Promise<number> = async path => { const stats = await statfs(path); return stats.bavail * stats.bsize; }): Promise<void> {
  const needed = (size - received) + size + headroomBytes;
  const free = await freeBytes(dir);
  if (free < needed) {
    throw refuse(507, `磁盘空间不足：传输并导入这个包约需 ${gib(needed)}，这个工作空间只剩 ${gib(free)}。`, 'no-space', { needed, free });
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
 * Lands a verified package: in place (moved there unless `placed`; the same package again keeps the copy already
 * there), import.json and a fresh token written, the import conversation opened.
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
  if (input.placed && dirname(file) !== join(pkgDir, 'package')) throw new HttpError(400, `数据包不在 ${dir}/package/ 下。`);
  const recordPath = join(pkgDir, 'import.json');
  const existing = await readRecord(recordPath);
  if (existing && existing.importId !== digest) throw refuse(409, `${dir} 已属于另一个数据包，请先移走它再导入。`, 'conflict');
  if (await fileSize(file) !== size) throw refuse(409, '数据包不在原处，或大小与传输时不一致，请重新传输。', 'package-missing');
  let pack: LandedPackage;
  if (input.placed) {
    pack = { path: relative(workspace.path, file), name, size, sha256: digest };
  } else {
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
  }
  const { tokenFile } = issueImportToken({ state: deps.state, importId: digest, workspace: realpathSync(workspace.path), station: deps.station });
  writeFileAtomic(recordPath, `${JSON.stringify({ format: importFormat, importId: digest,
    createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString(),
    workspace, bindings: await bindings(deps.workspaces.scope, workspace.path), dir, package: pack, token: tokenFile }, null, 2)}\n`);
  const session = await startConversation(deps, workspace.path, importTitle(digest.slice(0, 8)), importMessage(digest.slice(0, 8)));
  return { import: { importId: digest, dir, importJson: `${dir}/import.json`, package: pack }, duplicate: Boolean(existing), session };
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

const kits = new Map<string, Promise<ExportKit | undefined>>();

export const guideFile = 'export-v02/使用说明.txt';

/** The guide as plain text: each old environment's numbered steps, its commands indented, `{sha256}` the page's own words for it. */
export function guideText(guide: ExportGuide): string {
  const fill = (text: string) => fillExportGuide(text, guide);
  const lines = [guide.title, '', guide.intro];
  for (const environment of guide.environments) {
    lines.push('', `【${environment.label}】`);
    environment.steps.forEach((step, at) => {
      lines.push(`${at + 1}. ${fill(step.text)}`);
      if (step.code) lines.push(`   ${fill(step.code)}`);
      if (step.hint) lines.push(`   ${fill(step.hint)}`);
    });
    for (const note of environment.notes) lines.push(`· ${fill(note)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The export kit from this Bundle's migrate-v02 directory `dir`, made once per directory (its files never change
 * under a running station): the script, its skill and the guide's text; none without the directory or its files
 * (a service run from source).
 */
export function exportKit(dir: string | undefined): Promise<ExportKit | undefined> {
  if (!dir) return Promise.resolve(undefined);
  let kit = kits.get(dir);
  if (!kit) {
    kit = (async () => {
      const files = [['export-v02/SKILL.md', join(dir, 'skills', 'export-v02', 'SKILL.md')], ['export-v02/export-v02.mjs', join(dir, 'export-v02.mjs')]];
      try {
        const read = await Promise.all(files.map(async ([name, path]) => ({ name, body: await readFile(path), mtime: (await stat(path)).mtimeMs / 1000 })));
        const guidePath = join(dir, 'export-guide.json');
        const guide = JSON.parse(await readFile(guidePath, 'utf8')) as ExportGuide;
        read.push({ name: guideFile, body: Buffer.from(guideText(guide)), mtime: (await stat(guidePath)).mtimeMs / 1000 });
        const bytes = gzipSync(tarball(read));
        return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      } catch (error) {
        if (code(error) === 'ENOENT') return;
        throw error;
      }
    })();
    kits.set(dir, kit);
  }
  return kit;
}

export function createImportV02Upload(options: ImportV02Deps): { handle: RouteHandler } {
  /** 「导出」: the export conversation in the workspace. */
  async function startExport(req: IncomingMessage, res: ServerResponse, verify: () => void) {
    const input = await readJson(req, 4096);
    if (Object.keys(input).length !== 1) throw new HttpError(400, 'Expected {workspace}.');
    const workspace = enabledWorkspace(options.workspaces, input.workspace);
    verify();
    const session = await startConversation(options, workspace.path, exportTitle(workspace.name), exportMessage(workspace.path));
    if ('error' in session) throw refuse(503, session.error, 'no-harness');
    json(res, 200, { session });
  }

  return {
    async handle(req, res, url, ctx) {
      if (url.pathname !== exportPath) return false;
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      await startExport(req, res, ctx.verify);
      return true;
    },
  };
}
