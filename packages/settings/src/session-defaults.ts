import { join } from 'node:path';
import { object as record, readPicks, type Harness, type HarnessPicks, type ModelRef } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { readSmallFile, writeFileAtomic } from './state-file.ts';

const harnesses = ['pi', 'claude'] as const;
const fileName = 'session-defaults.json';
const saveFailure = '无法保存主机的会话默认值。';
type SavedDefaults = Partial<Record<Harness, { requested?: HarnessPicks; access?: unknown }>>;

/**
 * Writes each harness's row over the file. `damaged` (the read's verdict that the file was not readable as a whole)
 * is ignored: a file this version cannot read — one a newer version wrote, say — is overwritten, not kept.
 */
export function saveSessionDefaults(state: string, saved: SavedDefaults, damaged: boolean) {
  try {
    writeFileAtomic(join(state, fileName), defaultsFile(saved));
  } catch { throw new PfError('HTTP-503', saveFailure); }
}

/** The file's bytes: each harness's row. */
function defaultsFile(saved: SavedDefaults): string {
  const rows = Object.fromEntries(harnesses.flatMap(harness => saved[harness] ? [[harness, saved[harness]]] : []));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/**
 * The file the defaults read: each harness's row. The file is this version's own (the service writes it whole);
 * a row it cannot read counts the whole file as absent, and the next save replaces it. `damaged` is always false —
 * the station's caller still takes it, until its own half of this cleanup lands.
 */
export function loadSessionDefaults(state: string): { saved: SavedDefaults; damaged: boolean } {
  const file = readSmallFile(join(state, fileName), 16 * 1024);
  let data: Record<string, unknown> | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); }
    catch { /* unreadable JSON: read as absent */ }
  }
  if (!data) return { saved: {}, damaged: false };
  const saved: SavedDefaults = {};
  for (const harness of harnesses) {
    if (!Object.hasOwn(data, harness)) continue;
    const row = record(data[harness]);
    const requested = row?.requested === undefined ? undefined : readPicks(row.requested, harness === 'pi');
    if (!row || (row.requested !== undefined && !requested)) return { saved: {}, damaged: false };
    saved[harness] = { requested, access: row.access };
  }
  return { saved, damaged: false };
}

/** The model saved as a harness's new-session default, if any. */
export function savedDefaultModel(state: string, harness: Harness): ModelRef | undefined {
  return loadSessionDefaults(state).saved[harness]?.requested?.model;
}
