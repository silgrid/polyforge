import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LaneFiles, LaneHeader } from '@polyforge/contract';
import { errorText, writeAsync } from '@polyforge/kernel';
import { LaneError } from './errors.ts';
import { parse } from 'yaml';
import { laneName, parseHeader, relativeFile, splitLane } from '../model/header.ts';
import { localRoot, validateLaneFiles } from './installed.ts';

export type LaneCopyKind = 'new' | 'edit' | 'clone';
/** `_drafts/<wf_id>.json`; written last and authoritative for whether an edit copy exists. */
export type LaneCopyMeta = { kind: LaneCopyKind; baseHash: string; lastSavedName?: string; createdAt: string };
export type LaneCopyMetaRow = { id: string; meta: LaneCopyMeta };

const COPY_ID = /^wf_[0-9a-f]{16}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function newCopyId() {
  return `wf_${randomBytes(8).toString('hex')}`;
}

export function checkCopyId(id: string) {
  if (!COPY_ID.test(id)) throw new LaneError('lane-not-found', `workflow copy ${id} not found`);
  return id;
}

export function draftsRoot(workspace: string) {
  return join(localRoot(workspace), '_drafts');
}

export function copyDir(workspace: string, id: string) {
  return join(draftsRoot(workspace), checkCopyId(id));
}

export function copyMetaFile(workspace: string, id: string) {
  return join(draftsRoot(workspace), `${checkCopyId(id)}.json`);
}

export function copyMetaExists(workspace: string, id: string) {
  return COPY_ID.test(id) && existsSync(join(draftsRoot(workspace), `${id}.json`));
}

function validateCopyMeta(value: unknown, id: string): LaneCopyMeta {
  if (!isRecord(value) || !['new', 'edit', 'clone'].includes(String(value.kind))
      || typeof value.baseHash !== 'string' || typeof value.createdAt !== 'string'
      || (value.lastSavedName !== undefined && typeof value.lastSavedName !== 'string')) {
    throw new LaneError('lane-invalid', `workflow copy ${id} metadata is invalid`);
  }
  return {
    kind: value.kind as LaneCopyKind,
    baseHash: value.baseHash,
    ...(value.lastSavedName !== undefined ? { lastSavedName: value.lastSavedName } : {}),
    createdAt: value.createdAt,
  };
}

export async function readCopyMeta(workspace: string, id: string): Promise<LaneCopyMeta | null> {
  checkCopyId(id);
  let raw: string;
  try {
    raw = await readFile(copyMetaFile(workspace, id), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    throw new LaneError('lane-invalid', `workflow copy ${id} metadata is not valid JSON: ${errorText(err)}`);
  }
  return validateCopyMeta(parsed, id);
}

export async function requireCopyMeta(workspace: string, id: string): Promise<LaneCopyMeta> {
  const meta = await readCopyMeta(workspace, id);
  if (!meta) throw new LaneError('lane-not-found', `workflow copy ${id} not found`);
  return meta;
}

export async function writeCopyMeta(workspace: string, id: string, meta: LaneCopyMeta) {
  const kept = validateCopyMeta(meta, id);
  await writeAsync(copyMetaFile(workspace, id), Buffer.from(JSON.stringify(kept)), 0o600);
}

export async function listCopyMetas(workspace: string): Promise<LaneCopyMetaRow[]> {
  let entries: string[];
  try { entries = await readdir(draftsRoot(workspace)); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: LaneCopyMetaRow[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const id = entry.slice(0, -5);
    if (!COPY_ID.test(id)) continue;
    const meta = await readCopyMeta(workspace, id);
    if (meta) out.push({ id, meta });
  }
  return out.sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt) || a.id.localeCompare(b.id));
}

export async function removeCopyMeta(workspace: string, id: string) {
  await rm(copyMetaFile(workspace, id), { force: true });
}

export async function removeCopyDir(workspace: string, id: string) {
  await rm(copyDir(workspace, id), { recursive: true, force: true });
}

async function readDirFiles(dir: string, prefix = '', out: LaneFiles): Promise<LaneFiles> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw err;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await readDirFiles(full, rel, out);
    else if (entry.isFile()) out[rel] = await readFile(full, 'utf8');
  }
  return out;
}

export async function readCopyFilesRaw(workspace: string, id: string): Promise<LaneFiles> {
  return readDirFiles(copyDir(workspace, id), '', {});
}

function rawHeaderFields(md: string): { name?: string; summary?: string } {
  try {
    const value = parse(splitLane(md).yaml) as Record<string, unknown> | null;
    const name = typeof value?.lane === 'string' ? laneName(value.lane) : undefined;
    return { ...(name !== undefined ? { name } : {}), ...(typeof value?.summary === 'string' ? { summary: value.summary } : {}) };
  } catch {
    return {};
  }
}

export function parseCopyFiles(files: LaneFiles): { header: LaneHeader | null; name?: string; summary?: string; errors: string[] } {
  const errors: string[] = [];
  let header: LaneHeader | null = null;
  const md = files['LANE.md'];
  let raw: { name?: string; summary?: string } = {};
  if (typeof md !== 'string') {
    errors.push('LANE.md is missing');
  } else {
    try { header = parseHeader(md); } catch (err) { errors.push(errorText(err)); raw = rawHeaderFields(md); }
    if (header) {
      try { validateLaneFiles(header.lane, files); } catch (err) {
        const text = errorText(err);
        if (!errors.includes(text)) errors.push(text);
      }
    }
  }
  const name = header?.lane ?? raw.name;
  const summary = header?.summary ?? raw.summary;
  return { header, ...(name !== undefined ? { name } : {}), ...(summary !== undefined ? { summary } : {}), errors };
}

async function pruneCopyDir(dir: string, keep: Set<string>, prefix = ''): Promise<void> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await pruneCopyDir(full, keep, rel);
      const rest = await readdir(full).catch(() => []);
      if (!rest.length && !keep.has(rel)) await rm(full, { recursive: true, force: true });
    } else if (!keep.has(rel)) {
      await rm(full, { force: true });
    }
  }
}

/** Per-file atomic copy write: briefs, then LANE.md, then extra-file cleanup, then metadata last. */
export async function writeCopyTree(workspace: string, id: string, files: LaneFiles, meta: LaneCopyMeta) {
  checkCopyId(id);
  const dir = copyDir(workspace, id);
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const paths = Object.keys(files).sort((a, b) => Number(a === 'LANE.md') - Number(b === 'LANE.md'));
  for (const path of paths) {
    relativeFile(path);
    if (typeof files[path] !== 'string') throw new LaneError('lane-invalid', `文件内容不是文本：${path}`);
  }
  for (const path of paths) {
    if (path === 'LANE.md') continue;
    await writeAsync(join(dir, path), Buffer.from(files[path]!), 0o644);
  }
  if (paths.includes('LANE.md')) await writeAsync(join(dir, 'LANE.md'), Buffer.from(files['LANE.md']!), 0o644);
  await pruneCopyDir(dir, new Set(paths));
  await writeCopyMeta(workspace, id, meta);
}

export async function hasCopyDir(workspace: string, id: string) {
  return COPY_ID.test(id) && existsSync(copyDir(workspace, id));
}
