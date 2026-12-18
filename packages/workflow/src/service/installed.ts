import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LaneFiles, LaneHeader } from '@polyforge/contract';
import { errorText, writeAsync } from '@polyforge/kernel';
import { laneName, parseHeader, relativeFile, validateHeader } from '../model/header.ts';
import { LaneError } from './errors.ts';
import { withWorkspaceWrite } from './queue.ts';

export type ManifestState = 'installed' | 'deleted' | 'conflict';
export type ManifestBuiltin = { state: ManifestState; hash?: string; versionLabel?: string };
export type InstalledManifest = { format: 1; builtins: Record<string, ManifestBuiltin> };
type CustomMeta = { format: 1; labels: Record<string, string> };
export type PackageSeed = { name: string; files: LaneFiles; header: LaneHeader; hash: string; versionLabel: string };

const HEX = /^[0-9a-f]{64}$/;

export function localRoot(workspace: string) {
  return join(workspace, '.polyforge', 'workflows');
}

export function installedDir(workspace: string) {
  return join(localRoot(workspace), '_installed');
}

export function manifestFile(workspace: string) {
  return join(installedDir(workspace), 'manifest.json');
}

export function contentDir(workspace: string) {
  return join(installedDir(workspace), 'content');
}

export function contentPath(workspace: string, hash: string) {
  const hex = hash.startsWith('sha256:') ? hash.slice(7) : hash;
  return join(contentDir(workspace), hex);
}

function metaFile(workspace: string) {
  return join(installedDir(workspace), 'custom.json');
}

export function shortHash(hash: string) {
  const hex = hash.startsWith('sha256:') ? hash.slice(7) : hash;
  return `sha256:${hex.slice(0, 12)}`;
}

export function contentHash(files: LaneFiles) {
  const hash = createHash('sha256');
  const names = Object.keys(files).map(name => Buffer.from(name)).sort(Buffer.compare);
  for (const name of names) {
    const content = Buffer.from(files[name.toString()]);
    hash.update(`${name.length}:`).update(name).update(`\0${content.length}:`).update(content);
  }
  return 'sha256:' + hash.digest('hex');
}

export async function loadLane(dir: string, name: string, shared?: string): Promise<LaneFiles> {
  const md = await readFile(join(dir, 'LANE.md'), 'utf8');
  const files: LaneFiles = { 'LANE.md': md };
  for (const { brief } of parseHeader(md, name).steps) {
    if (!brief) continue;
    const base = shared && brief.startsWith('_shared/') ? shared : dir;
    files[brief] = await readFile(join(base, brief), 'utf8');
  }
  return files;
}

export function validateLaneFiles(name: string, files: LaneFiles) {
  if (!files || typeof files['LANE.md'] !== 'string') throw new Error('LANE.md is missing');
  for (const path of Object.keys(files)) {
    relativeFile(path);
    if (typeof files[path] !== 'string') throw new Error(`文件内容不是文本：${path}`);
  }
  return validateHeader(files['LANE.md'], Object.keys(files), name);
}

export async function readManifest(workspace: string): Promise<InstalledManifest | null> {
  let raw: string;
  try {
    raw = await readFile(manifestFile(workspace), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LaneError('lane-invalid', `workflow manifest is not valid JSON: ${errorText(err)}`);
  }
  const doc = parsed as Partial<InstalledManifest> | null;
  if (!doc || doc.format !== 1 || !doc.builtins || typeof doc.builtins !== 'object' || Array.isArray(doc.builtins)) {
    throw new LaneError('lane-invalid', 'workflow manifest has an unsupported shape');
  }
  for (const [name, entry] of Object.entries(doc.builtins)) {
    if (!entry || !['installed', 'deleted', 'conflict'].includes(entry.state)) {
      throw new LaneError('lane-invalid', `workflow manifest entry ${name} is invalid`);
    }
    if (entry.hash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(entry.hash)) {
      throw new LaneError('lane-invalid', `workflow manifest entry ${name} has an invalid hash`);
    }
  }
  return doc as InstalledManifest;
}

export async function writeManifest(workspace: string, manifest: InstalledManifest) {
  await writeAsync(manifestFile(workspace), Buffer.from(JSON.stringify(manifest)), 0o644);
}

async function readMeta(workspace: string): Promise<CustomMeta> {
  try {
    const parsed = JSON.parse(await readFile(metaFile(workspace), 'utf8')) as Partial<CustomMeta>;
    if (parsed?.format === 1 && parsed.labels && typeof parsed.labels === 'object') {
      return { format: 1, labels: parsed.labels as Record<string, string> };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return { format: 1, labels: {} };
}

async function writeMeta(workspace: string, meta: CustomMeta) {
  await writeAsync(metaFile(workspace), Buffer.from(JSON.stringify(meta)), 0o644);
}

export async function customLabels(workspace: string) {
  return (await readMeta(workspace)).labels;
}

export async function setCustomLabel(workspace: string, name: string, label: string | undefined) {
  const meta = await readMeta(workspace);
  if (label === undefined) delete meta.labels[name];
  else meta.labels[name] = label;
  await writeMeta(workspace, meta);
}

async function contentMatches(dir: string, files: LaneFiles) {
  for (const [path, body] of Object.entries(files)) {
    try {
      if (await readFile(join(dir, path), 'utf8') !== body) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function writeContent(workspace: string, files: LaneFiles): Promise<string> {
  const hash = contentHash(files);
  const hex = hash.slice(7);
  if (!HEX.test(hex)) throw new Error('invalid content hash');
  const root = contentDir(workspace);
  await mkdir(root, { recursive: true, mode: 0o755 });
  const final = join(root, hex);
  if (existsSync(final)) {
    if (await contentMatches(final, files)) return hash;
    await rm(final, { recursive: true, force: true });
  }
  const tmp = join(root, `.${hex}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const paths = Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'));
  try {
    for (const path of paths) {
      relativeFile(path);
      await writeAsync(join(tmp, path), Buffer.from(files[path]), 0o644);
    }
    try {
      await rename(tmp, final);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'ENOTDIR') throw err;
      await rm(tmp, { recursive: true, force: true });
    }
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return hash;
}

export async function readContent(workspace: string, hash: string, name: string): Promise<LaneFiles | null> {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) return null;
  const dir = contentPath(workspace, hash);
  if (!existsSync(join(dir, 'LANE.md'))) return null;
  return loadLane(dir, name);
}

export async function seedNames(factory: string) {
  const entries = await readdir(factory, { withFileTypes: true });
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')).map(e => e.name).sort();
}

export async function readPackageSeed(factory: string, name: string): Promise<PackageSeed> {
  const files = await loadLane(join(factory, name), name, factory);
  const header = validateLaneFiles(name, files);
  const hash = contentHash(files);
  return { name, files, header, hash, versionLabel: shortHash(hash) };
}

export async function customDirNames(workspace: string) {
  const local = localRoot(workspace);
  if (!existsSync(local)) return [] as string[];
  const entries = await readdir(local, { withFileTypes: true });
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')).map(e => e.name).sort();
}

const PENDING_DIR = /^\.(.+)\.(\d+\.[0-9a-f]{8})\.(tmp|old)$/;
async function validLaneDir(dir: string, name: string) {
  try {
    const files = await loadLane(dir, name);
    validateHeader(files['LANE.md'], Object.keys(files), name);
    return true;
  } catch { return false; }
}
/** Restore only this service's interrupted custom replacements; callers hold the workspace write queue. */
export async function recoverCustomDirs(workspace: string) {
  const local = localRoot(workspace);
  if (!existsSync(local)) return;
  const groups = new Map<string, Map<string, { tmp?: string; old?: string }>>();
  for (const entry of await readdir(local, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const match = PENDING_DIR.exec(entry.name);
    if (!match) continue;
    const name = match[1]!, suffix = match[2]!, kind = match[3] as 'tmp' | 'old';
    try { laneName(name); } catch { continue; }
    let bySuffix = groups.get(name);
    if (!bySuffix) { bySuffix = new Map(); groups.set(name, bySuffix); }
    const pair = bySuffix.get(suffix) ?? {};
    pair[kind] = join(local, entry.name);
    bySuffix.set(suffix, pair);
  }
  const errors: string[] = [];
  for (const [name, bySuffix] of groups) {
    const target = join(local, name);
    const entries = [...bySuffix.entries()].flatMap(([suffix, pair]) => [
      ...(pair.old ? [{ kind: 'old' as const, suffix, path: pair.old }] : []),
      ...(pair.tmp ? [{ kind: 'tmp' as const, suffix, path: pair.tmp }] : []),
    ]);
    let restored: string | undefined;
    const cleanup = async () => { for (const e of entries) if (e.path !== restored) await rm(e.path, { recursive: true, force: true }); };
    if (existsSync(target)) {
      if (await validLaneDir(target, name)) await cleanup();
      else errors.push(`lane ${name}: target is unreadable; pending replacement kept`);
      continue;
    }
    const olds = entries.filter(e => e.kind === 'old').sort((a, b) => b.suffix.localeCompare(a.suffix));
    if (!olds.length) {
      for (const tmpEntry of entries.filter(e => e.kind === 'tmp')) {
        if (!await validLaneDir(tmpEntry.path, name)) continue;
        try { await rename(tmpEntry.path, target); restored = tmpEntry.path; break; } catch { /* pure new tmp */ }
      }
      await cleanup();
      continue;
    }
    let failure = '';
    for (const candidate of olds) {
      if (!await validLaneDir(candidate.path, name)) { failure = `${candidate.path}: invalid lane content`; continue; }
      try { await rename(candidate.path, target); restored = candidate.path; failure = ''; break; }
      catch (err) { failure = `${candidate.path}: ${errorText(err)}`; break; }
    }
    if (restored) await cleanup();
    else errors.push(`lane ${name}: old copy kept for retry (${failure || 'not restored'})`);
  }
  if (errors.length) throw new LaneError('lane-invalid', `workflow recovery failed: ${errors.join('; ')}`);
}
export async function writeCustomDir(workspace: string, name: string, files: LaneFiles) {
  const local = localRoot(workspace);
  await mkdir(local, { recursive: true, mode: 0o755 });
  const target = join(local, name);
  const suffix = `${process.pid}.${randomBytes(4).toString('hex')}`;
  const tmp = join(local, `.${name}.${suffix}.tmp`);
  const old = join(local, `.${name}.${suffix}.old`);
  const paths = Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'));
  try {
    for (const path of paths) {
      relativeFile(path);
      await writeAsync(join(tmp, path), Buffer.from(files[path]), 0o644);
    }
    if (existsSync(target)) {
      await rename(target, old);
      try {
        await rename(tmp, target);
      } catch (err) {
        await rename(old, target).catch(() => {});
        throw err;
      }
      await rm(old, { recursive: true, force: true });
    } else {
      await rename(tmp, target);
    }
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function removeCustomDir(workspace: string, name: string) {
  const local = localRoot(workspace);
  await rm(join(local, name), { recursive: true, force: true });
  if (!existsSync(local)) return;
  const suffix = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\.${suffix}\\.\\d+\\.[0-9a-f]{8}\\.(tmp|old)$`);
  for (const entry of await readdir(local, { withFileTypes: true })) {
    if (entry.isDirectory() && pattern.test(entry.name)) await rm(join(local, entry.name), { recursive: true, force: true });
  }
}

export async function archiveCustom(workspace: string, name: string): Promise<string | null> {
  try {
    const files = await loadLane(join(localRoot(workspace), name), name);
    validateHeader(files['LANE.md'], Object.keys(files), name);
    return await writeContent(workspace, files);
  } catch {
    return null;
  }
}

export async function initializeWorkspace(factory: string, workspace: string): Promise<InstalledManifest> {
  if (!workspace) throw new LaneError('lane-invalid', 'workspace is required');
  return withWorkspaceWrite(workspace, async () => {
    await recoverCustomDirs(workspace);
    const existing = await readManifest(workspace);
    if (existing) return existing;
    const builtins: Record<string, ManifestBuiltin> = {};
    const local = localRoot(workspace);
    for (const name of await seedNames(factory)) {
      let seed: PackageSeed;
      try {
        seed = await readPackageSeed(factory, name);
      } catch {
        continue;
      }
      await writeContent(workspace, seed.files);
      if (existsSync(join(local, name))) builtins[name] = { state: 'conflict' };
      else builtins[name] = { state: 'installed', hash: seed.hash, versionLabel: seed.versionLabel };
    }
    const manifest: InstalledManifest = { format: 1, builtins };
    await writeManifest(workspace, manifest);
    return manifest;
  });
}
