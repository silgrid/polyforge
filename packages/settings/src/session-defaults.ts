import { join } from 'node:path';
import { candidateHarnesses, object as record, readPicks, type Harness, type HarnessPicks, type ModelRef } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { readSmallFile, writeFileAtomic } from './state-file.ts';

const harnesses = candidateHarnesses;
const fileName = 'session-defaults.json';
const saveFailure = '无法保存主机的会话默认值。';
type SavedDefaults = Partial<Record<Harness, { requested?: HarnessPicks; access?: unknown }>>;

/** A file this version cannot read is overwritten, not kept. */
export function saveSessionDefaults(state: string, saved: SavedDefaults) {
  try {
    writeFileAtomic(join(state, fileName), defaultsFile(saved));
  } catch { throw new PfError('HTTP-503', saveFailure); }
}

function defaultsFile(saved: SavedDefaults): string {
  const rows = Object.fromEntries(harnesses.flatMap(harness => saved[harness] ? [[harness, saved[harness]]] : []));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/** A file this version cannot read (one a newer version wrote, say) reads as absent, and the next save replaces it. */
export function loadSessionDefaults(state: string): SavedDefaults {
  const file = readSmallFile(join(state, fileName), 16 * 1024);
  let data: Record<string, unknown> | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); }
    catch { /* unreadable JSON: read as absent */ }
  }
  if (!data) return {};
  const saved: SavedDefaults = {};
  for (const harness of harnesses) {
    if (!Object.hasOwn(data, harness)) continue;
    const row = record(data[harness]);
    const requested = row?.requested === undefined ? undefined : readPicks(row.requested, harness);
    if (!row || (row.requested !== undefined && !requested)) return {};
    saved[harness] = { requested, access: row.access };
  }
  return saved;
}

export function savedDefaultModel(state: string, harness: Harness): ModelRef | undefined {
  return loadSessionDefaults(state)[harness]?.requested?.model;
}
