import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './http.ts';
import { packageNamePattern } from './system-packages.ts';

// A repository's environment declaration and the old host's snapshot (polyforge#319): what 重建环境 (env-rebuild.ts)
// reads. Both are plain data, read with no side effect; nothing here runs a command.
//
// Declaration: `<repo>/.polyforge/environment.json`, a file the repository keeps beside its other `.polyforge/` files,
// `format: "pf-environment/1"`. What the project needs beyond its toolchains (those stay in the root `.mise.toml`, which
// mise reads): systemPackages (Debian names, as 系统软件包), images (pulled by digest, built from a Dockerfile in the
// repository, or carried: pinned by ID, checked only), harnesses, skills (directories of the repository), piPackages
// (`npm:<name>@<version>`), claudePlugins (listed for a manual install), setup (a free check/run command pair the owner
// sees verbatim and ticks before it runs) and credentials (name and purpose only, never a value). Every field is
// optional. A key or a value this reader does not know refuses the whole file with the field it names (fail closed):
// a newer format is a new `format` string, never a field an older host would skip.
//
// Snapshot: `environment-snapshot.json` an import leaves in `<ws>/v02-import/<package 8>/`, written by the exporter on
// the old host, `format: "pf-environment-snapshot/1"`: what it had installed (toolchain versions by tool, Debian packages
// and their versions, images with ID and repo digests, harness versions), shown beside each item for comparison only.
// Another format reads as no snapshot; a malformed entry is dropped.

export const environmentFile = '.polyforge/environment.json';
export const environmentFormat = 'pf-environment/1';
export const snapshotFile = 'environment-snapshot.json';
export const snapshotFormat = 'pf-environment-snapshot/1';

export type HarnessId = 'pi' | 'claude';
export type DeclaredImage = { ref: string; purpose: string } & (
  | { pull: string }
  | { build: { context: string; file: string } }
  | { carry: true; id: string });
export type DeclaredSkill = { name: string; path: string };
export type DeclaredPlugin = { name: string; marketplace: string };
export type DeclaredSetup = { id: string; label: string; check: string; run: string };
export type DeclaredCredential = { name: string; purpose: string };
export type Declaration = {
  systemPackages: string[];
  images: DeclaredImage[];
  harnesses: HarnessId[];
  skills: DeclaredSkill[];
  piPackages: string[];
  claudePlugins: DeclaredPlugin[];
  setup: DeclaredSetup[];
  credentials: DeclaredCredential[];
};
export type DeclarationRead = { declaration: Declaration } | { error: string };

export type SnapshotImage = { ref: string; id: string; repoDigests: string[] };
export type Snapshot = {
  takenAt?: string;
  tools: Record<string, string[]>;
  systemPackages: Record<string, string>;
  images: SnapshotImage[];
  harnesses: Record<string, string>;
};

const maxEntries = 200;
const maxFileBytes = 256 * 1024;
/** An image name with an explicit tag: `[registry[:port]/]path:tag`. */
const imageRef = /^(?:[a-z0-9.-]+(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** The same name without a tag, pinned by digest. */
const pinnedRef = /^(?:[a-z0-9.-]+(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[0-9a-f]{64}$/;
const imageId = /^sha256:[0-9a-f]{64}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const pluginName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const piPackage = /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9][0-9A-Za-z.+-]{0,63}$/;
const toolName = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const version = /^[0-9A-Za-z][0-9A-Za-z.+_~:-]{0,127}$/;
const harnessIds = new Set<string>(['pi', 'claude']);
const keys = new Set(['format', 'systemPackages', 'images', 'harnesses', 'skills', 'piPackages', 'claudePlugins', 'setup', 'credentials']);

class Refusal extends Error {}
const refuse = (field: string, why: string): never => { throw new Refusal(`${environmentFile} 的 ${field} ${why}`); };

/** A path inside the repository: relative, no `..` segment, no backslash, at most 200 characters; `.` is the root. */
function repoPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('/') || value.includes('\\') ||
      !/^[A-Za-z0-9._/@+-]+$/.test(value) || value.split('/').some(part => part === '..' || part === '')) {
    return refuse(field, '必须是仓库里的相对路径（不含 ..）');
  }
  return value;
}

/** One line of text, 1–`max` characters. */
function line(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    return refuse(field, `必须是一行 1–${max} 个字符的文字`);
  }
  return value;
}

/** A command as the owner sees it: non-empty, at most 4000 characters, no NUL. */
function command(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')) {
    return refuse(field, '必须是 1–4000 个字符的命令');
  }
  return value;
}

/** An object with exactly the keys of `allowed` that `required` names, and no other. */
function fields(value: unknown, field: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const doc = record(value);
  if (!doc) return refuse(field, '必须是对象');
  for (const key of Object.keys(doc)) if (!required.includes(key) && !optional.includes(key)) refuse(`${field}.${key}`, '不认识');
  for (const key of required) if (!(key in doc)) refuse(`${field}.${key}`, '缺少');
  return doc;
}

/** A list of at most maxEntries entries, each read by `read`, no two with the same `key`. */
function list<T>(value: unknown, field: string, read: (item: unknown, field: string) => T, key: (item: T) => string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxEntries) return refuse(field, `必须是最多 ${maxEntries} 项的数组`);
  const seen = new Set<string>();
  return value.map((item, index) => {
    const read_ = read(item, `${field}[${index}]`);
    const id = key(read_);
    if (seen.has(id)) refuse(`${field}[${index}]`, `与前面的项重复（${id}）`);
    seen.add(id);
    return read_;
  });
}

function image(item: unknown, field: string): DeclaredImage {
  const doc = fields(item, field, ['ref', 'purpose'], ['pull', 'build', 'carry', 'id']);
  if (typeof doc.ref !== 'string' || doc.ref.length > 255 || !imageRef.test(doc.ref)) refuse(`${field}.ref`, '必须是带标签的镜像名（名字:标签）');
  const ref = doc.ref as string;
  const purpose = line(doc.purpose, `${field}.purpose`, 200);
  const ways = ['pull', 'build', 'carry'].filter(key => key in doc);
  if (ways.length !== 1) refuse(field, '必须且只能写 pull、build、carry 中的一种');
  if ('id' in doc && !('carry' in doc)) refuse(`${field}.id`, '只用于 carry');
  if ('pull' in doc) {
    if (typeof doc.pull !== 'string' || !pinnedRef.test(doc.pull)) refuse(`${field}.pull`, '必须是 <仓库>@sha256:<64 位十六进制>');
    return { ref, pull: doc.pull as string, purpose };
  }
  if ('build' in doc) {
    const build = fields(doc.build, `${field}.build`, ['context', 'file']);
    return { ref, build: { context: repoPath(build.context, `${field}.build.context`), file: repoPath(build.file, `${field}.build.file`) }, purpose };
  }
  if (doc.carry !== true) refuse(`${field}.carry`, '只能是 true');
  if (typeof doc.id !== 'string' || !imageId.test(doc.id)) refuse(`${field}.id`, '必须是 sha256:<64 位十六进制> 的镜像 ID');
  return { ref, carry: true, id: doc.id as string, purpose };
}

/** The declaration in `value`, or the first field it refuses. */
export function parseDeclaration(value: unknown): DeclarationRead {
  try {
    const doc = record(value);
    if (!doc) return { error: `${environmentFile} 不是 JSON 对象。` };
    if (doc.format !== environmentFormat) {
      return { error: `${environmentFile} 的格式是 ${typeof doc.format === 'string' ? doc.format.slice(0, 60) : '（没写）'}，此主机只读 ${environmentFormat}。` };
    }
    for (const key of Object.keys(doc)) if (!keys.has(key)) refuse(key, '不认识');
    return { declaration: {
      systemPackages: list(doc.systemPackages, 'systemPackages', (item, field) =>
        typeof item === 'string' && packageNamePattern.test(item) ? item : refuse(field, '必须是 Debian 软件包名'), name => name),
      images: list(doc.images, 'images', image, item => item.ref),
      harnesses: list(doc.harnesses, 'harnesses', (item, field) =>
        typeof item === 'string' && harnessIds.has(item) ? item as HarnessId : refuse(field, '只能是 pi 或 claude'), id => id),
      skills: list(doc.skills, 'skills', (item, field) => {
        const skill = fields(item, field, ['name', 'path']);
        if (typeof skill.name !== 'string' || !slug.test(skill.name)) refuse(`${field}.name`, '必须是小写字母、数字和 -');
        const path = repoPath(skill.path, `${field}.path`);
        // The repository itself is no skill: it would be walked on every look and copied whole into the skills directories.
        if (path.split('/').every(part => part === '.')) refuse(`${field}.path`, '必须是仓库里的一个子目录，不能是仓库根目录');
        return { name: skill.name as string, path };
      }, skill => skill.name),
      piPackages: list(doc.piPackages, 'piPackages', (item, field) =>
        typeof item === 'string' && piPackage.test(item) ? item : refuse(field, '必须是 npm:<包名>@<版本>'), spec => spec),
      claudePlugins: list(doc.claudePlugins, 'claudePlugins', (item, field) => {
        const plugin = fields(item, field, ['name', 'marketplace']);
        if (typeof plugin.name !== 'string' || !pluginName.test(plugin.name)) refuse(`${field}.name`, '不是插件名');
        if (typeof plugin.marketplace !== 'string' || !pluginName.test(plugin.marketplace)) refuse(`${field}.marketplace`, '不是插件市场名');
        return { name: plugin.name as string, marketplace: plugin.marketplace as string };
      }, plugin => `${plugin.name}@${plugin.marketplace}`),
      setup: list(doc.setup, 'setup', (item, field) => {
        const step = fields(item, field, ['id', 'label', 'check', 'run']);
        if (typeof step.id !== 'string' || !slug.test(step.id)) refuse(`${field}.id`, '必须是小写字母、数字和 -');
        return { id: step.id as string, label: line(step.label, `${field}.label`, 80), check: command(step.check, `${field}.check`),
          run: command(step.run, `${field}.run`) };
      }, step => step.id),
      credentials: list(doc.credentials, 'credentials', (item, field) => {
        const credential = fields(item, field, ['name', 'purpose']);
        if (typeof credential.name !== 'string' || !slug.test(credential.name)) refuse(`${field}.name`, '必须是小写字母、数字和 -');
        return { name: credential.name as string, purpose: line(credential.purpose, `${field}.purpose`, 200) };
      }, credential => credential.name),
    } };
  } catch (error) {
    if (error instanceof Refusal) return { error: `${error.message}。` };
    throw error;
  }
}

/** A small regular file's text, or undefined when absent; throws on anything else. */
function readSmall(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** `<repo>/.polyforge/environment.json`: undefined when the repository declares none, else its declaration or refusal. */
export function readDeclaration(repo: string): DeclarationRead | undefined {
  let text: string | undefined;
  try { text = readSmall(join(repo, environmentFile)); }
  catch (error) { return { error: `读不了 ${environmentFile}：${(error as NodeJS.ErrnoException).code ?? '未知错误'}。` }; }
  if (text === undefined) return;
  if (text.length > maxFileBytes) return { error: `${environmentFile} 超过 ${maxFileBytes / 1024} KB。` };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { error: `${environmentFile} 不是有效的 JSON。` }; }
  return parseDeclaration(value);
}

/** A string-to-string map's valid entries (key by `keyPattern`, value by `version`). */
function versions(value: unknown, keyPattern: RegExp): Record<string, string> {
  const doc = record(value);
  if (!doc) return {};
  return Object.fromEntries(Object.entries(doc).filter(([key, item]) =>
    keyPattern.test(key) && typeof item === 'string' && version.test(item)) as [string, string][]);
}

/** The old host's snapshot in `value`; undefined for another format or not an object. */
export function parseSnapshot(value: unknown): Snapshot | undefined {
  const doc = record(value);
  if (!doc || doc.format !== snapshotFormat) return;
  const tools: Record<string, string[]> = {};
  for (const [tool, list_] of Object.entries(record(doc.tools) ?? {})) {
    if (!toolName.test(tool) || !Array.isArray(list_)) continue;
    const valid = list_.filter((item): item is string => typeof item === 'string' && version.test(item)).slice(0, maxEntries);
    if (valid.length) tools[tool] = valid;
  }
  const images = (Array.isArray(doc.images) ? doc.images : []).slice(0, 1000).flatMap((item): SnapshotImage[] => {
    const row = record(item);
    if (typeof row?.ref !== 'string' || !imageRef.test(row.ref) || typeof row.id !== 'string' || !imageId.test(row.id)) return [];
    const digests = Array.isArray(row.repoDigests) ? row.repoDigests.filter((entry): entry is string =>
      typeof entry === 'string' && pinnedRef.test(entry)) : [];
    return [{ ref: row.ref, id: row.id, repoDigests: digests }];
  });
  return {
    ...(typeof doc.takenAt === 'string' && !Number.isNaN(Date.parse(doc.takenAt)) ? { takenAt: doc.takenAt } : {}),
    tools, systemPackages: versions(doc.systemPackages, packageNamePattern), images, harnesses: versions(doc.harnesses, slug),
  };
}

/** The snapshot at `path`; undefined when absent, unreadable or not one. */
export function readSnapshot(path: string): Snapshot | undefined {
  try {
    const text = readSmall(path);
    return text === undefined || text.length > 16 * maxFileBytes ? undefined : parseSnapshot(JSON.parse(text));
  } catch { return; }
}
