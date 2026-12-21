// Project settings import from config.toml: the pending upload file, its archived copy and the
// reader the transition uses until the file is resolved.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { at, withWriteLock, writeHooked } from '@polyforge/kernel';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import { checkConfig, type ConfigDocument } from './model/config-file.ts';
import { ConfigConflict } from './store/config-file.ts';
import { parse, render } from './store/config-toml.ts';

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

/** The one transition spelling: an imported file's `butler.auto_start` reads as `auto_run` until its upload resolves. */
export function importedProjectSettings(settings: Record<string, unknown>): unknown {
  const butler = settings.butler;
  if (!butler || typeof butler !== 'object' || Array.isArray(butler) || !('auto_start' in butler)) return settings;
  const { auto_start: start, ...rest } = butler as Record<string, unknown>;
  return { ...settings, butler: { ...rest, ...(rest.auto_run === undefined ? { auto_run: start } : {}) } };
}

/** The old settings a project still carries in its pending import file, if any. */
export function pendingProjectSettings(dataDir: string, hub: string, project: string): Record<string, unknown> | undefined {
  for (const { entries } of pendingProjectImportFiles(dataDir)) {
    const found = entries.find(entry => entry.hub === hub && entry.project === project);
    if (found) return found.settings;
  }
}

function readLoose(path: string): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}

/** The old project keys moved out of config.toml, kept for the archive and the upload retry. */
export async function importLegacyProjectSettings(cfgPath: string, dataDir: string, now = () => new Date()): Promise<PendingProjectSettings[]> {
  return withWriteLock(cfgPath, () => {
    const text = readLoose(cfgPath);
    if (!text) return [];
    const parsed = parse(text);
    const entries: PendingProjectSettings[] = [];
    const patches: { workspace: string; value: Record<string, unknown> }[] = [];
    for (const [workspace, ws] of Object.entries(parsed.config.workspace as unknown as Record<string, Record<string, unknown>>)) {
      const sections = (ws.project ?? {}) as Record<string, Record<string, unknown>>;
      let changed = false;
      const nextProjects: Record<string, Record<string, unknown>> = {};
      for (const [project, section] of Object.entries(sections)) {
        const { hub, ...legacy } = section;
        if (!Object.keys(legacy).length) { nextProjects[project] = section; continue; }
        entries.push({ hub: String(hub ?? ''), project, workspace, settings: legacy });
        nextProjects[project] = { hub };
        changed = true;
      }
      if (changed) patches.push({ workspace, value: { ...ws, project: nextProjects } });
    }
    if (!entries.length) return [];
    let source = text;
    for (const patch of patches) {
      const doc = parse(source);
      source = doc.section({ workspace: patch.workspace }).replace(render({ workspace: patch.workspace }, patch.value));
    }
    checkConfig(parse(source).config as ConfigDocument);
    const dir = projectImportsDir(dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    let path = join(dir, `project-settings-${stamp}.json`);
    for (let n = 1; existsSync(path); n++) path = join(dir, `project-settings-${stamp}-${n}.json`);
    writeFileAtomic(path, JSON.stringify({ pending: entries }), { mode: 0o600 });
    if (readLoose(cfgPath) !== text) throw new ConfigConflict();
    writeHooked(cfgPath, Buffer.from(source), 0o600, () => at('config.before-rename'), () => at('config.after-rename'));
    return entries;
  });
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
