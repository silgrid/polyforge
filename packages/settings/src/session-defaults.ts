import { join } from 'node:path';
import { object as record, readPicks, type Harness, type HarnessPicks, type ModelRef } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';

const harnesses = ['pi', 'claude'] as const;
const fileName = 'session-defaults.json';
const readFailure = '无法读取主机的会话默认值。';
const saveFailure = '无法保存主机的会话默认值。';
type SavedDefaults = Partial<Record<Harness, { requested?: HarnessPicks; access?: unknown }>>;

export function saveSessionDefaults(state: string, saved: SavedDefaults, damaged: boolean) {
  const path = join(state, fileName);
  try {
    if (damaged) moveAside(path);
    writeFileAtomic(path, defaultsFile(saved));
  } catch { throw new PfError('HTTP-503', saveFailure); }
}

/** The file's bytes: each harness's row. */
function defaultsFile(saved: SavedDefaults): string {
  const rows = Object.fromEntries(harnesses.flatMap(harness => saved[harness] ? [[harness, saved[harness]]] : []));
  return `${JSON.stringify(rows, null, 2)}\n`;
}

// A file that is not valid as a whole is still read harness by harness: a row this version cannot read (one a newer
// version wrote, say) counts as absent, and `damaged` asks the next write to move the file aside instead of overwriting it.
export function loadSessionDefaults(state: string): { saved: SavedDefaults; damaged: boolean } {
  const path = join(state, fileName);
  const file = readSmallFile(path, 16 * 1024);
  if (file.kind === 'missing') return { saved: {}, damaged: false };
  if (file.kind === 'unopenable' || file.kind === 'not-file') throw new PfError('HTTP-503', readFailure);
  let data: Record<string, unknown> | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); }
    catch { /* unreadable JSON */ }
  }
  if (!data) return { saved: {}, damaged: true };
  const saved: SavedDefaults = {};
  let damaged = false;
  for (const harness of harnesses) {
    if (!Object.hasOwn(data, harness)) continue;
    const row = record(data[harness]);
    const requested = row?.requested === undefined ? undefined : readPicks(row.requested, harness === 'pi');
    if (!row || (row.requested !== undefined && !requested)) damaged = true;
    else {
      saved[harness] = { requested, access: row.access };
    }
  }
  return { saved, damaged };
}

/** The model saved as a harness's new-session default, if any. Throws when the defaults file cannot be read at all. */
export function savedDefaultModel(state: string, harness: Harness): ModelRef | undefined {
  return loadSessionDefaults(state).saved[harness]?.requested?.model;
}
