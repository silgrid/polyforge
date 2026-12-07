// scheduleconfirm.ts — this host's word on the schedules it runs. A schedule that is not built in runs its check
// command on this host, so it runs only once this host's operator confirmed that exact content (its hash): an install
// here, or `pf ops schedules enable`, after the review that prints every command. A changed file is a new hash and
// asks again. The record also holds the built-in schedules this host switched off, and those it switched on (an
// opt-in built-in one runs only then). It stays on this host, never in AIHub:
//
//   <data-dir>/schedule-confirmations.json   {"version":1,"confirmed":[{hash,name,source,at,by}],"disabled":[name],"enabled":[name]}
//
// An unreadable record confirms nothing and disables nothing (the station logs its error). Written atomically.

import * as fsp from 'node:fs/promises';
import { writeAsync } from '../atomicfile/index.ts';
import { join } from '../gostd/filepath.ts';

export const ScheduleConfirmationsFile = 'schedule-confirmations.json';

/** Where a confirmed schedule comes from: a workspace's own directory, or a registry version (name@vN). */
export interface ScheduleConfirmation {
  hash: string;
  name: string;
  source: string;
  at: string;
  by: string;
}

export interface ScheduleRecord {
  version: 1;
  confirmed: ScheduleConfirmation[];
  disabled: string[];
  enabled: string[];
}

export function scheduleConfirmationsPath(dataDir: string): string {
  return join(dataDir, ScheduleConfirmationsFile);
}

/** readScheduleRecord: the host's record (empty when absent); an unreadable one throws. */
export async function readScheduleRecord(dataDir: string): Promise<ScheduleRecord> {
  let raw: string;
  try {
    raw = await fsp.readFile(scheduleConfirmationsPath(dataDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, confirmed: [], disabled: [], enabled: [] };
    throw err;
  }
  const rec = JSON.parse(raw) as Partial<ScheduleRecord> | null;
  if (rec === null || typeof rec !== 'object' || rec.version !== 1 || !Array.isArray(rec.confirmed)) {
    throw new Error(`${scheduleConfirmationsPath(dataDir)} is not a schedule confirmations record (version 1)`);
  }
  return {
    version: 1,
    confirmed: rec.confirmed.filter((c) => typeof c?.hash === 'string' && typeof c.name === 'string'),
    disabled: Array.isArray(rec.disabled) ? rec.disabled.filter((n) => typeof n === 'string') : [],
    enabled: Array.isArray(rec.enabled) ? rec.enabled.filter((n) => typeof n === 'string') : [],
  };
}

async function write(dataDir: string, rec: ScheduleRecord): Promise<void> {
  await writeAsync(scheduleConfirmationsPath(dataDir), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o644);
}

async function readOrEmpty(dataDir: string): Promise<ScheduleRecord> {
  try {
    return await readScheduleRecord(dataDir);
  } catch {
    return { version: 1, confirmed: [], disabled: [], enabled: [] };
  }
}

/** confirmSchedule: this host runs the schedule name at hash; an older confirmation of the name is replaced. */
export async function confirmSchedule(dataDir: string, c: { hash: string; name: string; source: string; by?: string }): Promise<ScheduleConfirmation> {
  const rec = await readOrEmpty(dataDir);
  const entry: ScheduleConfirmation = { hash: c.hash, name: c.name, source: c.source, at: new Date().toISOString(), by: c.by ?? '' };
  rec.confirmed = [...rec.confirmed.filter((x) => x.name !== c.name), entry];
  rec.disabled = rec.disabled.filter((n) => n !== c.name);
  await write(dataDir, rec);
  return entry;
}

/** disableSchedule: this host stops running name — its confirmation goes, and a built-in one is listed switched off. */
export async function disableSchedule(dataDir: string, name: string, builtin: boolean): Promise<void> {
  const rec = await readOrEmpty(dataDir);
  rec.confirmed = rec.confirmed.filter((x) => x.name !== name);
  rec.disabled = rec.disabled.filter((n) => n !== name);
  rec.enabled = rec.enabled.filter((n) => n !== name);
  if (builtin) rec.disabled.push(name);
  await write(dataDir, rec);
}

/** enableBuiltin: a built-in schedule runs on this host — one it switched off again, an opt-in one from now on. */
export async function enableBuiltin(dataDir: string, name: string): Promise<void> {
  const rec = await readOrEmpty(dataDir);
  rec.disabled = rec.disabled.filter((n) => n !== name);
  rec.enabled = [...rec.enabled.filter((n) => n !== name), name];
  await write(dataDir, rec);
}

/** builtinOn: whether this host runs the built-in schedule name (optIn: it is off until switched on). */
export function builtinOn(rec: ScheduleRecord, name: string, optIn: boolean): boolean {
  if (rec.disabled.includes(name)) return false;
  return !optIn || rec.enabled.includes(name);
}

/** isConfirmed: the record confirms name at exactly hash. */
export function isConfirmed(rec: ScheduleRecord, name: string, hash: string): boolean {
  return rec.confirmed.some((c) => c.name === name && c.hash === hash);
}
