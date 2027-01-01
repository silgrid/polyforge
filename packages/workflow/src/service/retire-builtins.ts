import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/kernel';
import {
  listCopyMetas, readCopyFilesRaw, removeCopyDir, removeCopyMeta, writeCopyMeta, type LaneCopyMetaRow,
} from './copies.ts';
import {
  contentHash, isBuiltinName, lanesManifestFile, writeLaneManifest, type LaneManifest, type LaneManifestEntry,
} from './installed.ts';

function relatedCopies(rows: readonly LaneCopyMetaRow[], name: string, entry: LaneManifestEntry): LaneCopyMetaRow[] {
  return rows.filter(row => row.id === entry.id || (row.meta.kind === 'edit' && row.meta.lastSavedName === name));
}

async function backupManifestOnce(custom: string): Promise<void> {
  const source = lanesManifestFile(custom);
  const backup = `${source}.bak`;
  if (!existsSync(source) || existsSync(backup)) return;
  await writeAsync(backup, await readFile(source), 0o644);
}

async function settleCopy(custom: string, row: LaneCopyMetaRow, keepLane: boolean): Promise<void> {
  const raw = await readCopyFilesRaw(custom, row.id);
  if (contentHash(raw) === row.meta.baseHash) {
    await removeCopyMeta(custom, row.id);
    await removeCopyDir(custom, row.id);
    return;
  }
  if (keepLane) return;
  await writeCopyMeta(custom, row.id, {
    kind: 'new',
    baseHash: row.meta.baseHash,
    createdAt: row.meta.createdAt,
  });
}

// Remove once every host has upgraded past this version.
export async function retireBuiltinsLocked(
  factory: string,
  custom: string,
  manifest: LaneManifest | null,
): Promise<LaneManifest | null> {
  if (!manifest) return null;
  const retired = Object.entries(manifest.lanes)
    .filter(([name, entry]) => !isBuiltinName(factory, name) && !entry.origin && entry.seen !== undefined);
  if (!retired.length) return manifest;
  await backupManifestOnce(custom);
  const allCopies = await listCopyMetas(custom);
  for (const [name, entry] of retired) {
    const hasCustom = existsSync(join(custom, name));
    for (const row of relatedCopies(allCopies, name, entry)) {
      await settleCopy(custom, row, hasCustom);
    }
    if (hasCustom) {
      delete entry.seen;
      delete entry.trial;
    } else {
      delete manifest.lanes[name];
    }
  }
  await writeLaneManifest(custom, manifest);
  return manifest;
}
