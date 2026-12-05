// laneconfirm.ts — this host's confirmations of public workflow relaxations (polyforge#286 dev.31 REG-HOST;
// OD-AM15, inv/dev31/auth-model.md §6.1; docs/reference/workflow-contract.md, "Pinned lanes"). A public workflow
// version whose steps loosen an access key past the built-in default (today only `network: open`) never runs
// silently on a host: a claim of a work item pinned to it ends the work item blocked naming the looser keys until
// this host's operator confirms them once — on the host's page, or by installing or cloning that version here (the
// CLI and the page call confirmLaneRelaxations). The record stays on this host, never in AIHub:
//
//   <data-dir>/lane-confirmations.json   {"version":1,"confirmed":[{hash,name,version,keys,at,by}]}
//
// keyed by content hash (the version's identity); keys are relaxationKey strings (<step>.<key>=<value>). A key a
// later engine finds looser that the record does not hold asks again. An unreadable record confirms nothing (the
// claim blocks on every looser key; the daemon log names the record's error). Written atomically; two writers at once may lose one confirmation, which
// only asks again. dev.30 never reads this file.

import * as fsp from 'node:fs/promises';
import { writeAsync } from '../atomicfile/index.ts';
import { join } from '../gostd/filepath.ts';

/** LaneConfirmationsFile: the record under the Host data dir. */
export const LaneConfirmationsFile = 'lane-confirmations.json';

/** One looser key of one step (harness/access LooserKey's shape). */
export interface RelaxedKey {
  step: string;
  key: string;
  value: string;
}

/** One confirmation: a version's looser keys this host's operator accepted. */
export interface LaneConfirmation {
  hash: string;
  name: string;
  version: number;
  keys: string[];
  at: string;
  by: string;
}

interface Record {
  version: 1;
  confirmed: LaneConfirmation[];
}

/** laneConfirmationsPath: the record of the Host data dir. */
export function laneConfirmationsPath(dataDir: string): string {
  return join(dataDir, LaneConfirmationsFile);
}

/** relaxationKey: one looser key as the record and a blocked reason name it: <step>.<key>=<value>. */
export function relaxationKey(k: RelaxedKey): string {
  return `${k.step}.${k.key}=${k.value}`;
}

/** readLaneConfirmations: the host's confirmations (none when the record is absent); an unreadable record throws. */
export async function readLaneConfirmations(dataDir: string): Promise<LaneConfirmation[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(laneConfirmationsPath(dataDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const rec = JSON.parse(raw) as Partial<Record> | null;
  if (rec === null || typeof rec !== 'object' || rec.version !== 1 || !Array.isArray(rec.confirmed)) {
    throw new Error(`${laneConfirmationsPath(dataDir)} is not a lane confirmations record (version 1)`);
  }
  return rec.confirmed.filter((c) => typeof c?.hash === 'string' && Array.isArray(c.keys));
}

/** unconfirmedRelaxations: the keys (relaxationKey strings) of the version hash this host has not confirmed; throws an unreadable record. */
export async function unconfirmedRelaxations(dataDir: string, hash: string, keys: readonly string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const have = new Set<string>();
  for (const c of await readLaneConfirmations(dataDir)) if (c.hash === hash) for (const k of c.keys) have.add(k);
  return keys.filter((k) => !have.has(k));
}

/**
 * confirmLaneRelaxations: record that this host's operator accepts the looser keys of one public workflow version
 * (the library function the CLI's install and clone and the page's "confirm and continue" call). Keys already
 * confirmed for the version are kept; an unreadable record is replaced.
 */
export async function confirmLaneRelaxations(
  dataDir: string,
  c: { hash: string; name: string; version: number; keys: readonly (string | RelaxedKey)[]; by?: string },
): Promise<LaneConfirmation> {
  let all: LaneConfirmation[];
  try {
    all = await readLaneConfirmations(dataDir);
  } catch {
    all = [];
  }
  const keys = c.keys.map((k) => (typeof k === 'string' ? k : relaxationKey(k)));
  const prev = all.find((x) => x.hash === c.hash);
  const merged = [...new Set([...(prev?.keys ?? []), ...keys])].sort();
  const entry: LaneConfirmation = { hash: c.hash, name: c.name, version: Number(c.version), keys: merged, at: new Date().toISOString(), by: c.by ?? '' };
  const rec: Record = { version: 1, confirmed: [...all.filter((x) => x.hash !== c.hash), entry] };
  await writeAsync(laneConfirmationsPath(dataDir), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o644);
  return entry;
}
