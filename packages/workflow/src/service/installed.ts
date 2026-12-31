import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LANE_AGENT_FILE,
  LANE_TRIAL_FILE,
  scriptOf,
  type LaneFiles,
  type LaneHeader,
  type LaneVersionRecord,
  type ShareMark,
  type ShareOrigin,
} from '@polyforge/contract';
import { errorText, writeAsync } from '@polyforge/kernel';
import { parseAgent } from '../model/agent.ts';
import { laneName, parseHeader, relativeFile, validateHeader } from '../model/header.ts';
import { LaneError } from './errors.ts';

export type LaneShareOrigin = ShareOrigin & { content: string };

export type LaneManifestEntry = {
  id: string;
  source: { kind: 'workspace' };
  versions: LaneVersionRecord[];
  using?: string;
  seen?: string;
  trial?: string;
  origin?: LaneShareOrigin;
};
export type LaneManifest = { format: 1; lanes: Record<string, LaneManifestEntry> };

const HEX = /^[0-9a-f]{64}$/;
const LANE_ID = /^wf_[0-9a-f]{16}$/;
const VERSION_HASH = /^sha256:[0-9a-f]{64}$/;
export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function customWorkflowsDir(hostDataDir: string) {
  return join(hostDataDir, 'custom-workflows');
}

function versionsDir(root: string) {
  return join(root, '_versions');
}

export function lanesManifestFile(root: string) {
  return join(versionsDir(root), 'lanes.json');
}

export function contentDir(root: string) {
  return join(versionsDir(root), 'content');
}

export function contentPath(root: string, hash: string) {
  const hex = hash.startsWith('sha256:') ? hash.slice(7) : hash;
  return join(contentDir(root), hex);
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
  const header = parseHeader(md, name);
  const files: LaneFiles = { 'LANE.md': md, ...(header.steps.some(scriptOf) && await readTreeFiles(join(dir, 'scripts'), 'scripts')) };
  for (const { brief } of header.steps) {
    if (!brief) continue;
    const local = join(dir, brief);
    const sharedPath = shared && brief.startsWith('_shared/') ? join(shared, brief) : undefined;
    const path = sharedPath && !existsSync(local) ? sharedPath : local;
    files[brief] = await readFile(path, 'utf8');
  }
  const agent = await readOptional(join(dir, LANE_AGENT_FILE));
  return laneFiles(header, { ...files, ...(agent && { [LANE_AGENT_FILE]: agent }) });
}

export function laneFiles({ steps }: LaneHeader, all: LaneFiles): LaneFiles {
  const briefs = steps.map(step => step.brief), scripted = steps.some(scriptOf);
  return Object.fromEntries(Object.entries(all).filter(([path, text]) =>
    path === 'LANE.md' || (path === LANE_AGENT_FILE && text.trim()) || briefs.includes(path) || (scripted && path.startsWith('scripts/'))));
}

const readOptional = (file: string): Promise<string | undefined> =>
  readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => err.code === 'ENOENT' ? undefined : Promise.reject(err));

export const loadTrial = (dir: string) => readOptional(join(dir, LANE_TRIAL_FILE));

export function withTrial(files: LaneFiles, trial: string | undefined): LaneFiles {
  return trial === undefined ? files : { ...files, [LANE_TRIAL_FILE]: trial };
}

export function validateLaneFiles(name: string | undefined, files: LaneFiles, read = parseHeader) {
  if (!files || typeof files['LANE.md'] !== 'string') throw new Error('LANE.md is missing');
  for (const path of Object.keys(files)) {
    relativeFile(path);
    if (typeof files[path] !== 'string') throw new Error(`文件内容不是文本：${path}`);
  }
  parseAgent(files[LANE_AGENT_FILE]);
  return validateHeader(files['LANE.md'], Object.keys(files), name, read);
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const ORIGIN_FIELDS = ['hub', 'user', 'item', 'by', 'version', 'at', 'hash'] as const;

function validateShareMarks(name: string, value: unknown): ShareMark[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has invalid shared marks`);
  }
  const marks: ShareMark[] = [];
  for (const item of value) {
    if (!isRecord(item) || !nonEmpty(item.hub) || !nonEmpty(item.hash)) {
      throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid shared mark`);
    }
    marks.push({ hub: item.hub, hash: item.hash });
  }
  return marks.length ? marks : undefined;
}

function validateLaneOrigin(name: string, value: unknown): LaneShareOrigin | undefined {
  if (value === undefined) return undefined;
  const bad = !isRecord(value)
    || !ORIGIN_FIELDS.every(field => nonEmpty(value[field]))
    || (value.seen !== undefined && !nonEmpty(value.seen))
    || typeof value.content !== 'string'
    || !VERSION_HASH.test(value.content);
  if (bad) throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid origin`);
  return {
    hub: value.hub as string,
    user: value.user as string,
    item: value.item as string,
    by: value.by as string,
    version: value.version as string,
    at: value.at as string,
    hash: value.hash as string,
    content: value.content as string,
    ...(value.seen !== undefined ? { seen: value.seen as string } : {}),
  };
}

function validateLaneManifestEntry(name: string, entry: unknown): LaneManifestEntry {
  if (!isRecord(entry) || typeof entry.id !== 'string' || !LANE_ID.test(entry.id)
      || !isRecord(entry.source) || !Array.isArray(entry.versions)) {
    throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} is invalid`);
  }
  if (entry.source.kind !== 'workspace') throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid source`);
  const versions: LaneVersionRecord[] = [];
  for (const row of entry.versions) {
    if (!isRecord(row) || typeof row.label !== 'string' || !row.label.trim()
        || typeof row.hash !== 'string' || !VERSION_HASH.test(row.hash)
        || typeof row.savedAt !== 'string' || !row.savedAt) {
      throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid version`);
    }
    const shared = validateShareMarks(name, row.shared);
    versions.push({ label: row.label, hash: row.hash, savedAt: row.savedAt, ...(shared ? { shared } : {}) });
  }
  if (entry.using !== undefined && (typeof entry.using !== 'string' || !entry.using.trim())) {
    throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid using version`);
  }
  if (entry.seen !== undefined && (typeof entry.seen !== 'string' || !VERSION_HASH.test(entry.seen))) {
    throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid seen hash`);
  }
  if (entry.trial !== undefined && typeof entry.trial !== 'string') {
    throw new LaneError('lane-invalid', `workflow lanes manifest entry ${name} has an invalid trial`);
  }
  const origin = validateLaneOrigin(name, entry.origin);
  return {
    id: entry.id,
    source: { kind: 'workspace' },
    versions,
    ...(entry.using !== undefined ? { using: entry.using } : {}),
    ...(entry.seen !== undefined ? { seen: entry.seen } : {}),
    ...(entry.trial !== undefined ? { trial: entry.trial } : {}),
    ...(origin ? { origin } : {}),
  };
}

export async function readLaneManifest(root: string): Promise<LaneManifest | null> {
  let raw: string;
  try {
    raw = await readFile(lanesManifestFile(root), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    throw new LaneError('lane-invalid', `workflow lanes manifest is not valid JSON: ${errorText(err)}`);
  }
  if (!isRecord(parsed) || parsed.format !== 1 || !isRecord(parsed.lanes)) {
    throw new LaneError('lane-invalid', 'workflow lanes manifest has an unsupported shape');
  }
  const lanes: Record<string, LaneManifestEntry> = {};
  for (const [name, entry] of Object.entries(parsed.lanes)) {
    try { laneName(name); } catch { throw new LaneError('lane-invalid', `workflow lanes manifest lane ${name} is invalid`); }
    lanes[name] = validateLaneManifestEntry(name, entry);
  }
  return { format: 1, lanes };
}

export async function writeLaneManifest(root: string, manifest: LaneManifest) {
  await writeAsync(lanesManifestFile(root), Buffer.from(JSON.stringify(manifest)), 0o644);
}

export function emptyLaneManifest(): LaneManifest {
  return { format: 1, lanes: {} };
}

export function versionByLabel(entry: LaneManifestEntry | undefined, label: string | undefined): LaneVersionRecord | undefined {
  if (!entry || !label) return undefined;
  return entry.versions.find(version => version.label === label);
}

export function versionLabelForHash(entry: LaneManifestEntry | undefined, hash: string): string | undefined {
  return entry?.versions.findLast(version => version.hash === hash)?.label;
}

export function resolveUsing(entry: LaneManifestEntry | undefined, dirHash: string | undefined): LaneVersionRecord | undefined {
  if (!entry || !dirHash) return undefined;
  if (entry.using !== undefined) return versionByLabel(entry, entry.using);
  if (entry.origin) return undefined;
  return entry.versions.findLast(version => version.hash === dirHash);
}

export function latestVersion(entry: LaneManifestEntry | undefined): LaneVersionRecord | undefined {
  return entry?.versions.at(-1);
}

export function nextVersionLabel(versions: readonly LaneVersionRecord[], now = new Date()): string {
  const day = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const prefix = `${day}.`;
  let highest = 0;
  for (const version of versions) {
    if (!version.label.startsWith(prefix)) continue;
    const suffix = version.label.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) continue;
    highest = Math.max(highest, Number(suffix));
  }
  return `${prefix}${highest + 1}`;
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

export async function writeContent(root: string, files: LaneFiles): Promise<string> {
  const hash = contentHash(files);
  const hex = hash.slice(7);
  if (!HEX.test(hex)) throw new Error('invalid content hash');
  const library = contentDir(root);
  await mkdir(library, { recursive: true, mode: 0o755 });
  const final = join(library, hex);
  if (existsSync(final)) {
    if (await contentMatches(final, files)) return hash;
    await rm(final, { recursive: true, force: true });
  }
  const tmp = join(library, `.${hex}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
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

export async function readContent(root: string, hash: string, name: string): Promise<LaneFiles | null> {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) return null;
  const dir = contentPath(root, hash);
  if (!existsSync(join(dir, 'LANE.md'))) return null;
  return loadLane(dir, name);
}

export async function readTreeFiles(dir: string, prefix = '', out: LaneFiles = {}): Promise<LaneFiles> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => err.code === 'ENOENT' ? [] : Promise.reject(err));
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await readTreeFiles(full, rel, out);
    else if (entry.isFile()) out[rel] = await readFile(full, 'utf8');
  }
  return out;
}

export async function readContentFiles(root: string, hash: string): Promise<LaneFiles | null> {
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) return null;
  const dir = contentPath(root, hash);
  if (!existsSync(join(dir, 'LANE.md'))) return null;
  return readTreeFiles(dir, '', {});
}

async function laneDirNames(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')).map(e => e.name).sort();
}

export function builtinNames(factory: string) {
  return laneDirNames(factory);
}

export function isBuiltinName(factory: string, name: string) {
  return existsSync(join(factory, name));
}

export async function customDirNames(root: string) {
  return existsSync(root) ? laneDirNames(root) : [];
}

const PENDING_DIR = /^\.(.+)\.(\d+\.[0-9a-f]{8})\.(tmp|old|del)$/;
async function validLaneDir(root: string, dir: string, name: string) {
  try {
    const files = await loadLane(dir, name, root);
    validateHeader(files['LANE.md'], Object.keys(files), name);
    return true;
  } catch { return false; }
}
export async function recoverCustomDirs(root: string) {
  if (!existsSync(root)) return;
  const groups = new Map<string, Map<string, { tmp?: string; old?: string }>>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const match = PENDING_DIR.exec(entry.name);
    if (!match) continue;
    if (match[3] === 'del') { await rm(join(root, entry.name), { recursive: true, force: true }); continue; }
    const name = match[1]!, suffix = match[2]!, kind = match[3] as 'tmp' | 'old';
    try { laneName(name); } catch { continue; }
    let bySuffix = groups.get(name);
    if (!bySuffix) { bySuffix = new Map(); groups.set(name, bySuffix); }
    const pair = bySuffix.get(suffix) ?? {};
    pair[kind] = join(root, entry.name);
    bySuffix.set(suffix, pair);
  }
  const errors: string[] = [];
  for (const [name, bySuffix] of groups) {
    const target = join(root, name);
    const entries = [...bySuffix.entries()].flatMap(([suffix, pair]) => [
      ...(pair.old ? [{ kind: 'old' as const, suffix, path: pair.old }] : []),
      ...(pair.tmp ? [{ kind: 'tmp' as const, suffix, path: pair.tmp }] : []),
    ]);
    let restored: string | undefined;
    const cleanup = async () => { for (const e of entries) if (e.path !== restored) await rm(e.path, { recursive: true, force: true }); };
    if (existsSync(target)) {
      if (await validLaneDir(root, target, name)) await cleanup();
      else errors.push(`lane ${name}: target is unreadable; pending replacement kept`);
      continue;
    }
    const olds = entries.filter(e => e.kind === 'old').sort((a, b) => b.suffix.localeCompare(a.suffix));
    if (!olds.length) {
      for (const tmpEntry of entries.filter(e => e.kind === 'tmp')) {
        if (!await validLaneDir(root, tmpEntry.path, name)) continue;
        try { await rename(tmpEntry.path, target); restored = tmpEntry.path; break; } catch {}
      }
      await cleanup();
      continue;
    }
    let failure = '';
    for (const candidate of olds) {
      if (!await validLaneDir(root, candidate.path, name)) { failure = `${candidate.path}: invalid lane content`; continue; }
      try { await rename(candidate.path, target); restored = candidate.path; failure = ''; break; }
      catch (err) { failure = `${candidate.path}: ${errorText(err)}`; break; }
    }
    if (restored) await cleanup();
    else errors.push(`lane ${name}: old copy kept for retry (${failure || 'not restored'})`);
  }
  if (errors.length) throw new LaneError('lane-invalid', `workflow recovery failed: ${errors.join('; ')}`);
}
export async function writeCustomDir(root: string, name: string, files: LaneFiles) {
  await mkdir(root, { recursive: true, mode: 0o755 });
  const target = join(root, name);
  const suffix = `${process.pid}.${randomBytes(4).toString('hex')}`;
  const tmp = join(root, `.${name}.${suffix}.tmp`);
  const old = join(root, `.${name}.${suffix}.old`);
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

export async function removeCustomDir(root: string, name: string) {
  if (!existsSync(root)) return;
  // Renamed away first: a removal cut short must not leave half a lane under its name.
  const gone = join(root, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.del`);
  if (existsSync(join(root, name))) await rename(join(root, name), gone);
  await rm(gone, { recursive: true, force: true });
  const suffix = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\.${suffix}\\.\\d+\\.[0-9a-f]{8}\\.(tmp|old)$`);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && pattern.test(entry.name)) await rm(join(root, entry.name), { recursive: true, force: true });
  }
}
