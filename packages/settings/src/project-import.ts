// One-time import of the project settings that used to live in config.toml: the pending upload file,
// its archived copy and the reader the transition uses until the file is resolved.
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import { configFile } from './store/config-file.ts';
import type { ProjectSettings } from './model/config-file.ts';

export interface PendingProjectSettings {
  hub: string;
  project: string;
  workspace: string;
  settings: Record<string, unknown>;
}

export function projectImportsDir(dataDir: string): string {
  return join(dataDir, 'imports');
}

function isPendingName(name: string): boolean {
  return /^project-settings-.+\.json$/.test(name) && !name.endsWith('.archived.json');
}

function entriesOf(path: string): PendingProjectSettings[] {
  const file = readSmallFile(path, 16 * 1024 * 1024);
  if (file.kind !== 'file') return [];
  try {
    const value = JSON.parse(file.bytes.toString()) as { pending?: unknown };
    if (!Array.isArray(value.pending)) return [];
    return value.pending.filter((row): row is PendingProjectSettings => {
      const r = row as Partial<PendingProjectSettings> | null;
      return !!r && typeof r.hub === 'string' && typeof r.project === 'string' && typeof r.workspace === 'string' &&
        !!r.settings && typeof r.settings === 'object' && !Array.isArray(r.settings);
    });
  } catch { return []; }
}

/** Every unresolved pending file with its entries, oldest name first. */
export function pendingProjectImportFiles(dataDir: string): { path: string; entries: PendingProjectSettings[] }[] {
  let names: string[];
  try { names = readdirSync(projectImportsDir(dataDir)).filter(isPendingName).sort(); }
  catch { return []; }
  return names.map(name => {
    const path = join(projectImportsDir(dataDir), name);
    return { path, entries: entriesOf(path) };
  }).filter(row => row.entries.length > 0);
}

/** The old settings a project still carries in its pending import file, if any. */
export function pendingProjectSettings(dataDir: string, hub: string, project: string): Record<string, unknown> | undefined {
  for (const { entries } of pendingProjectImportFiles(dataDir)) {
    const found = entries.find(entry => entry.hub === hub && entry.project === project);
    if (found) return found.settings;
  }
}

/** The old project keys moved out of config.toml, kept for the archive and the upload retry. */
export async function importLegacyProjectSettings(cfgPath: string, dataDir: string, now = () => new Date()): Promise<PendingProjectSettings[]> {
  const file = configFile(cfgPath);
  const doc = file.read();
  const entries: PendingProjectSettings[] = [];
  const pendingUpdates: { workspace: string; snapshot: { cas: string }; projects: Record<string, ProjectSettings> }[] = [];
  for (const [workspace, ws] of Object.entries(doc.workspace)) {
    const snapshot = file.read({ workspace });
    let changed = false;
    const projects = { ...ws.project };
    for (const [project, section] of Object.entries(ws.project ?? {})) {
      const { hub, ...legacy } = section as unknown as Record<string, unknown>;
      if (!Object.keys(legacy).length) continue;
      entries.push({ hub: String(hub), project, workspace, settings: legacy });
      projects[project] = { hub: String(hub) } as ProjectSettings;
      changed = true;
    }
    if (changed) pendingUpdates.push({ workspace, snapshot, projects });
  }
  if (!entries.length) return [];
  const dir = projectImportsDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  let path = join(dir, `project-settings-${stamp}.json`);
  for (let n = 1; existsSync(path); n++) path = join(dir, `project-settings-${stamp}-${n}.json`);
  writeFileAtomic(path, JSON.stringify({ pending: entries }), { mode: 0o600 });
  for (const update of pendingUpdates) {
    await file.update({ workspace: update.workspace }, { project: update.projects }, update.snapshot);
  }
  return entries;
}

/** The settings shape AIHub stores: the old auto_start key becomes auto_run. */
export function uploadableProjectSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
  const butler = copy.butler as Record<string, unknown> | undefined;
  if (butler && typeof butler === 'object' && 'auto_start' in butler) {
    if (!('auto_run' in butler)) butler.auto_run = butler.auto_start;
    delete butler.auto_start;
  }
  return copy;
}

/** Moves resolved entries to the archived file; the pending file is re-read after the network awaits. */
export function resolvePendingImport(filePath: string, resolved: PendingProjectSettings[]): void {
  if (!resolved.length || !existsSync(filePath)) return;
  const keys = new Set(resolved.map(entry => `${entry.hub}/${entry.project}`));
  const current = entriesOf(filePath);
  const resolvedNow = current.filter(entry => keys.has(`${entry.hub}/${entry.project}`));
  if (!resolvedNow.length) return;
  const remaining = current.filter(entry => !keys.has(`${entry.hub}/${entry.project}`));
  const archived = filePath.replace(/\.json$/, '.archived.json');
  if (!remaining.length && !existsSync(archived)) {
    renameSync(filePath, archived);
    return;
  }
  const prior = existsSync(archived) ? entriesOf(archived) : [];
  writeFileAtomic(archived, JSON.stringify({ pending: [...prior, ...resolvedNow] }), { mode: 0o600 });
  if (remaining.length) writeFileAtomic(filePath, JSON.stringify({ pending: remaining }), { mode: 0o600 });
  else unlinkSync(filePath);
}
